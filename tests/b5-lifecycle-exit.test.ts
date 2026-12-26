import test from "node:test";
import assert from "node:assert/strict";
import * as deadline from "../src/exit-deadline.ts";
import { withExitDeadline } from "../src/restart.ts";

test("restart uses the shared exit deadline", () => {
    assert.equal(withExitDeadline, deadline.withExitDeadline);
});

for (const mode of ["drain", "reject", "timeout"]) {
    test(`exit waits for logger — ${mode}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const events: string[] = [];
        let settle!: () => void;
        const drain = () => new Promise<void>((resolve, reject) => {
            events.push("closing");
            settle = () => mode === "reject" ? reject(new Error("failed")) : resolve();
        });
        const pending = deadline.exitAfterLoggerClose(17, drain, (code) => { events.push("exit " + code); });
        await Promise.resolve();
        assert.deepEqual(events, ["closing"]);
        t.mock.timers.tick(deadline.EXIT_FLUSH_DEADLINE_MS - 1);
        await Promise.resolve();
        assert.deepEqual(events, ["closing"]);
        if (mode === "timeout") t.mock.timers.tick(1);
        else settle();
        await pending;
        settle();
        t.mock.timers.tick(deadline.EXIT_FLUSH_DEADLINE_MS);
        assert.deepEqual(events, ["closing", "exit 17"]);
    });
}
