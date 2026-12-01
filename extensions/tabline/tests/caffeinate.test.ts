/** Keep-awake: unit tests with a fake spawn, then the real loader with a fake `caffeinate` on PATH. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCaffeinate, describeCaffeinate, parseMode } from "../src/caffeinate.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "tabline-caffeinate-"));
process.env.TMPDIR = tmp; // keep the tab registry away from live Pi tabs
process.env.TABLINE_AUTOTUNE = "0";
process.env.TABLINE_CAFFEINATE = "sleep"; // the real-loader test below uses a fake binary on PATH
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

class FakeChild extends EventEmitter {
	pid = 4242;
	killed: string[] = [];
	unrefs = 0;
	kill(signal: string) { this.killed.push(signal); return true; }
	unref() { this.unrefs++; }
}

function fake(options: { platform?: string; env?: Record<string, string>; throws?: boolean } = {}) {
	const spawned: { args: string[]; child: FakeChild; options: unknown }[] = [];
	const spawnImpl = ((command: string, args: string[], spawnOptions: unknown) => {
		assert.equal(command, "caffeinate");
		if (options.throws) throw new Error("spawn failed");
		const child = new FakeChild();
		spawned.push({ args, child, options: spawnOptions });
		return child;
	}) as any;
	const c = createCaffeinate({ platform: options.platform ?? "darwin", pid: 777, env: options.env ?? {}, spawnImpl });
	return { c, spawned };
}

test("a run holds one caffeinate -i tied to Pi's pid; repeated starts do not respawn", () => {
	const { c, spawned } = fake();
	c.acquire(); c.acquire(); c.acquire();
	assert.equal(spawned.length, 1);
	assert.deepEqual(spawned[0].args, ["-i", "-w", "777"]);
	assert.deepEqual(spawned[0].options, { stdio: "ignore" });
	assert.equal(spawned[0].child.unrefs, 1, "must not keep Pi alive");
	assert.deepEqual({ ...c.status() }, { mode: "sleep", supported: true, held: true, wanted: true, pid: 4242, failed: false });
});

test("settling releases it, a second release is a no-op, the next run holds again", () => {
	const { c, spawned } = fake();
	c.acquire();
	c.release(); c.release();
	assert.deepEqual(spawned[0].child.killed, ["SIGTERM"]);
	assert.equal(c.status().held, false);
	assert.equal(c.status().wanted, false);
	c.acquire();
	assert.equal(spawned.length, 2);
	assert.equal(c.status().held, true);
});

test("display mode adds -d; off never spawns; switching mid-run restarts with the new flags", () => {
	const display = fake({ env: { TABLINE_CAFFEINATE: "display" } });
	display.c.acquire();
	assert.deepEqual(display.spawned[0].args, ["-d", "-i", "-w", "777"]);

	const off = fake({ env: { TABLINE_CAFFEINATE: "off" } });
	off.c.acquire();
	assert.equal(off.spawned.length, 0);

	const { c, spawned } = fake();
	c.acquire();
	c.setMode("display");
	assert.deepEqual(spawned[0].child.killed, ["SIGTERM"]);
	assert.deepEqual(spawned[1].args, ["-d", "-i", "-w", "777"]);
	c.setMode("display"); // unchanged: no restart
	assert.equal(spawned.length, 2);
	c.setMode("off");
	assert.deepEqual(spawned[1].child.killed, ["SIGTERM"]);
	assert.equal(c.status().held, false);
	c.setMode("sleep"); // the run is still active, so sleep prevention comes back
	assert.equal(spawned.length, 3);
});

test("an unexpected exit is replaced on the next turn; a stale exit cannot clear a newer child", () => {
	const { c, spawned } = fake();
	c.acquire();
	spawned[0].child.emit("exit", 0);
	assert.equal(c.status().held, false);
	c.acquire(); // next turn_start
	assert.equal(spawned.length, 2);
	c.release(); c.acquire();
	assert.equal(spawned.length, 3);
	spawned[1].child.emit("exit", null); // the killed one reports late
	assert.equal(c.status().held, true);
});

test("not macOS, a missing command or a throwing spawn: silent, no retry storm", () => {
	const linux = fake({ platform: "linux" });
	linux.c.acquire();
	assert.equal(linux.spawned.length, 0);
	assert.equal(describeCaffeinate(linux.c.status()), "caffeinate: only available on macOS");

	const missing = fake();
	missing.c.acquire();
	missing.spawned[0].child.emit("error", Object.assign(new Error("spawn caffeinate ENOENT"), { code: "ENOENT" }));
	assert.equal(missing.c.status().failed, true);
	missing.c.release(); missing.c.acquire(); missing.c.acquire();
	assert.equal(missing.spawned.length, 1, "no respawn after a failure");
	missing.c.setMode("display"); // a mode change is an explicit retry
	assert.equal(missing.spawned.length, 2);

	const throwing = fake({ throws: true });
	assert.doesNotThrow(() => throwing.c.acquire());
	assert.equal(throwing.c.status().failed, true);
});

test("modes parse strictly and the status line says what is held", () => {
	assert.equal(parseMode(" Sleep "), "sleep");
	assert.equal(parseMode("display"), "display");
	assert.equal(parseMode("off"), "off");
	assert.equal(parseMode("on"), undefined);
	assert.equal(parseMode(undefined), undefined);
	const { c } = fake();
	assert.match(describeCaffeinate(c.status()), /sleep · idle, holds while Pi works · system stays awake, display may sleep/);
	c.acquire();
	assert.match(describeCaffeinate(c.status()), /holding \(pid 4242\)/);
	c.setMode("off");
	assert.equal(describeCaffeinate(c.status()), "caffeinate: off");
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (condition: () => boolean, ms = 3000) => {
	const end = Date.now() + ms;
	while (!condition() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
	return condition();
};

test("through pi's real loader: agent start holds a process, settle and shutdown release it, /caffeinate switches mode", { skip: process.platform !== "darwin" }, async () => {
	// A fake `caffeinate` first on PATH records its argv and pid, then waits like the real one.
	const bin = fs.mkdtempSync(path.join(tmp, "bin-"));
	const log = path.join(bin, "calls.log");
	fs.writeFileSync(path.join(bin, "caffeinate"), `#!/bin/sh\necho "$$ $*" >> "${log}"\nexec sleep 60\n`, { mode: 0o755 });
	const oldPath = process.env.PATH;
	process.env.PATH = `${bin}:${oldPath}`;
	try {
		const pkg = fs.realpathSync(path.join(here, "..", "..", "..", "node_modules", "@earendil-works", "pi-coding-agent"));
		const loader = await import(pathToFileURL(path.join(pkg, "dist", "core", "extensions", "loader.js")).href);
		const { extensions, errors } = await loader.loadExtensions([path.join(here, "..", "index.ts")], here);
		assert.deepEqual(errors, []);
		const ext = extensions[0];
		assert.ok(ext.commands.has("caffeinate"));
		const notes: string[] = [];
		const ctx: any = {
			mode: "tui", cwd: tmp, sessionManager: { getEntries: () => [] },
			ui: { setFooter() {}, notify: (m: string) => notes.push(m), onTerminalInput: () => () => {}, getEditorComponent: () => ({}), setWorkingIndicator() {} },
		};
		const emit = async (type: string, event: unknown = {}) => { for (const h of ext.handlers.get(type) ?? []) await h(event, ctx); };
		const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
		const pids = () => calls().map(line => Number(line.split(" ")[0]));

		await emit("session_start");
		assert.equal(calls().length, 0, "nothing is held while idle");

		await emit("agent_start");
		assert.ok(await waitFor(() => calls().length === 1));
		assert.equal(calls()[0].split(" ").slice(1).join(" "), `-i -w ${process.pid}`);
		await emit("turn_start"); await emit("turn_start");
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.equal(calls().length, 1, "turns inside a run reuse the same process");
		const first = pids()[0];
		assert.ok(alive(first));

		await emit("agent_settled", { aborted: false });
		assert.ok(await waitFor(() => !alive(first)), "released when the run settles");

		await ext.commands.get("caffeinate").handler("display", ctx);
		assert.match(notes.at(-1)!, /display · idle/);
		await emit("agent_start");
		assert.ok(await waitFor(() => calls().length === 2));
		assert.equal(calls()[1].split(" ").slice(1).join(" "), `-d -i -w ${process.pid}`);
		await ext.commands.get("caffeinate").handler("off", ctx);
		const second = pids()[1];
		assert.ok(await waitFor(() => !alive(second)), "switching off releases a live hold");
		await ext.commands.get("caffeinate").handler("bogus", ctx);
		assert.match(notes.at(-1)!, /usage: \/caffeinate/);

		await ext.commands.get("caffeinate").handler("sleep", ctx);
		await emit("agent_start");
		assert.ok(await waitFor(() => calls().length === 3));
		const third = pids()[2];
		await emit("session_shutdown");
		assert.ok(await waitFor(() => !alive(third)), "shutdown releases");

		// Subagent / print mode never holds.
		ctx.mode = "print";
		await emit("agent_start");
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.equal(calls().length, 3);
		await emit("agent_settled", { aborted: false });
	} finally {
		process.env.PATH = oldPath;
	}
});
