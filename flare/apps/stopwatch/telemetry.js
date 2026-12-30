import { fs } from "/libs/flare/fs.js";

// Append-only NDJSON telemetry recorder for a single run.
//
// The companion file is a sibling of the run JSON with a `.telemetry.jsonl`
// suffix (one JSON object per line). Lines are buffered in memory and flushed
// to disk in batches through the native append command, so recording stays
// cheap even at 250 ms sample rates and survives the webview being paused.
export class TelemetryRecorder {
    constructor(path) {
        this.path = path;
        this.pending = [];
        this.lines = 0;
        this.bytes = 0;
        this.failures = 0;
        this.lastError = null;
        this.started = false;
        this.stopped = false;
        this.timer = null;
        this.queue = Promise.resolve();
        this.startWall = Date.now();
    }

    _format(obj) {
        const rec = { ...obj };
        if (rec.w === undefined) rec.w = Date.now();
        if (rec.p === undefined) rec.p = Math.round(performance.now() * 10) / 10;
        return JSON.stringify(rec);
    }

    start(firstRecord) {
        if (this.started) return this.queue;
        this.started = true;
        this.startWall = Date.now();
        let line;
        try {
            line = this._format(firstRecord) + "\n";
        } catch (err) {
            console.error("telemetry: failed to format first record", err);
            line = "{\"type\":\"meta\",\"error\":\"format_failed\"}\n";
        }
        this.queue = this.queue.then(async () => {
            try {
                await fs.promises.writeFile(this.path, line, { encoding: "utf8" });
                this.lines += 1;
                this.bytes += line.length;
            } catch (err) {
                this.failures += 1;
                this.lastError = err && err.message ? err.message : String(err);
                console.error("telemetry: failed to create file", err);
            }
        });
        this.timer = setInterval(() => this.flush(), 1000);
        return this.queue;
    }

    record(obj) {
        if (!this.started || this.stopped) return;
        try {
            this.pending.push(this._format(obj));
            if (this.pending.length >= 250) this.flush();
        } catch (err) {
            console.error("telemetry: failed to format record", err);
        }
    }

    flush() {
        if (!this.started || this.pending.length === 0) return this.queue;
        const chunk = this.pending.join("\n") + "\n";
        this.pending = [];
        this.queue = this.queue.then(async () => {
            try {
                await fs.promises.appendFile(this.path, chunk, { encoding: "utf8" });
                this.bytes += chunk.length;
                this.lines += chunk.split("\n").length - 1;
            } catch (err) {
                this.failures += 1;
                this.lastError = err && err.message ? err.message : String(err);
                console.error("telemetry: append failed", err);
                // Keep the failed chunk for a retry, but bound the backlog so a
                // persistent write failure cannot exhaust memory.
                this.pending.unshift(chunk.replace(/\n$/, ""));
                if (this.pending.length > 400) {
                    this.pending.splice(0, this.pending.length - 200);
                    this.failures += 1;
                }
            }
        });
        return this.queue;
    }

    stats() {
        return {
            lines: this.lines,
            bytes: this.bytes,
            failures: this.failures,
            lastError: this.lastError,
            buffered: this.pending.length,
            durationMs: Date.now() - this.startWall,
        };
    }

    async close(finalRecord) {
        if (!this.started) return;
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (finalRecord) {
            try {
                this.pending.push(this._format(finalRecord));
            } catch (err) {
                console.error("telemetry: failed to format final record", err);
            }
        }
        this.stopped = true;
        while (this.pending.length > 0) {
            const chunk = this.pending.join("\n") + "\n";
            this.pending = [];
            try {
                await this.queue;
            } catch (err) {
                // queue steps already catch their own errors
            }
            this.queue = this.queue.then(async () => {
                try {
                    await fs.promises.appendFile(this.path, chunk, { encoding: "utf8" });
                    this.bytes += chunk.length;
                    this.lines += chunk.split("\n").length - 1;
                } catch (err) {
                    this.failures += 1;
                    this.lastError = err && err.message ? err.message : String(err);
                    console.error("telemetry: final append failed", err);
                    // Drop the chunk rather than looping forever on close.
                }
            });
        }
        try {
            await this.queue;
        } catch (err) {
            // ignore
        }
    }
}
