const { CompositeDisposable, Emitter, Task } = require("lumine");

const BROWSE_WATCHDOG_MS = 15_000;
const QUERY_TIMEOUT_MS = 30_000;

class BrowseClient {
  constructor(filePath) {
    this.filePath = filePath;
    this.epoch = 0;
    this.revision = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.queue = [];
    this.emitter = new Emitter();
    this.destroyed = false;
    this.startBrowseTask();
  }

  startBrowseTask() {
    if (this.destroyed) return;
    this.stopBrowseTask();
    this.epoch += 1;
    const task = new Task(require.resolve("./sqlite/browse-task"));
    this.task = task;
    const fail = (error) => this.handleTaskFailure(task, error);
    this.taskSubscriptions = new CompositeDisposable(
      task.on("sqlite-view:reply", (reply) => {
        if (this.task === task) this.handleReply(reply);
      }),
      task.on("task:error", (message) => fail(new Error(message))),
      task.on("task:cancelled", () => fail(codeError("CANCELLED"))),
      task.on("task:failed", fail),
    );
    task.start({ path: this.filePath, epoch: this.epoch, revision: this.revision }, (result) => {
      if (result?.error) fail(toError(result.error));
    });
  }

  request(op, payload = {}, { replaceKey = null } = {}) {
    if (this.destroyed) return Promise.reject(codeError("DESTROYED"));
    return new Promise((resolve, reject) => {
      if (replaceKey) {
        const previous = this.queue.findIndex((entry) => entry.replaceKey === replaceKey);
        if (previous >= 0) {
          this.queue.splice(previous, 1)[0].reject(codeError("SUPERSEDED"));
        }
      }
      this.queue.push({ op, payload, resolve, reject, replaceKey });
      this.pump();
    });
  }

  pump() {
    if (this.destroyed || this.active || !this.queue.length) return;
    if (!this.task) this.startBrowseTask();
    const next = this.queue.shift();
    const request = {
      v: 1,
      epoch: this.epoch,
      id: this.nextId++,
      revision: this.revision,
      op: next.op,
      payload: next.payload,
    };
    this.active = request.id;
    this.pending.set(request.id, next);
    this.watchdog = setTimeout(() => {
      const pending = this.pending.get(request.id);
      if (!pending) return;
      this.pending.delete(request.id);
      this.active = null;
      pending.reject(codeError("TIMEOUT", "SQLite browse request timed out."));
      this.restart(this.filePath, { invalidate: true });
    }, BROWSE_WATCHDOG_MS);
    try {
      this.task.send({ event: "sqlite-view:request", args: [request] });
    } catch (error) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
      this.pending.delete(request.id);
      this.active = null;
      next.reject(error);
      this.restart(this.filePath, { invalidate: true });
    }
  }

  cancelQueued(replaceKey) {
    const index = this.queue.findIndex((entry) => entry.replaceKey === replaceKey);
    if (index < 0) return false;
    this.queue.splice(index, 1)[0].reject(codeError("SUPERSEDED"));
    return true;
  }

  handleReply(reply) {
    if (!reply || reply.epoch !== this.epoch) return;
    if (reply.event === "database-changed") {
      this.revision = Math.max(this.revision + 1, reply.revision || reply.result?.revision || 0);
      this.rejectPending(codeError("STALE_REVISION"));
      this.emitter.emit("did-change-database", reply.result || reply);
      return;
    }
    if (reply.event === "database-error") {
      this.emitter.emit("did-fail", toError(reply.error));
      return;
    }
    const pending = this.pending.get(reply.id);
    if (!pending || reply.id !== this.active) return;
    clearTimeout(this.watchdog);
    this.watchdog = null;
    this.pending.delete(reply.id);
    this.active = null;
    if (Number.isInteger(reply.revision)) this.revision = reply.revision;
    if (reply.ok) pending.resolve(reply.result);
    else pending.reject(toError(reply.error));
    this.pump();
  }

  handleTaskFailure(task, error) {
    if (this.destroyed || this.task !== task) return;
    this.stopBrowseTask();
    this.rejectPending(error);
    this.emitter.emit("did-fail", error);
  }

  rejectPending(error, pump = true) {
    clearTimeout(this.watchdog);
    this.watchdog = null;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.active = null;
    if (pump) this.pump();
  }

  rejectAll(error) {
    this.rejectPending(error, false);
    for (const { reject } of this.queue.splice(0)) reject(error);
  }

  restart(filePath = this.filePath, { invalidate = false } = {}) {
    this.filePath = filePath;
    this.stopBrowseTask();
    this.rejectPending(codeError("RESTARTED"), false);
    if (invalidate) this.revision += 1;
    this.startBrowseTask();
    this.pump();
    if (invalidate) {
      this.emitter.emit("did-change-database", {
        restarted: true,
        revision: this.revision,
      });
    }
  }

  runQuery(sql, onEvent) {
    require("./sql-source").checkQueryLength(sql.length);
    this.cancelQuery();
    const task = new Task(require.resolve("./sqlite/query-task"));
    this.queryTask = task;
    let sawTerminalEvent = false;
    const finish = (error, cancel = false) => {
      if (this.queryTask !== task) return false;
      this.queryTask = null;
      this.finishQuery = null;
      clearTimeout(timeout);
      subscriptions.dispose();
      const stopped = cancel ? task.cancel() : task.terminate();
      if (error && !sawTerminalEvent) onEvent?.({ type: "error", error });
      return stopped;
    };
    const timeout = setTimeout(
      () => finish({ code: "TIMEOUT", message: "Query timed out." }, true),
      QUERY_TIMEOUT_MS,
    );
    const subscriptions = new CompositeDisposable(
      task.on("sqlite-view:query-event", (event) => {
        if (this.queryTask !== task || sawTerminalEvent) return;
        sawTerminalEvent = event?.type === "error" || event?.type === "done";
        onEvent?.(event);
      }),
      task.on("task:cancelled", () => finish({ code: "CANCELLED", message: "Query cancelled." })),
      task.on("task:failed", (error) => finish(error)),
    );
    this.finishQuery = finish;
    try {
      task.start({ path: this.filePath, sql, revision: this.revision }, (summary) =>
        finish(summary?.error),
      );
    } catch (error) {
      finish(error);
    }
    return task;
  }

  runCount(payload) {
    this.cancelCount();
    return new Promise((resolve, reject) => {
      const task = new Task(require.resolve("./sqlite/count-task"));
      this.countTask = task;
      const finish = (error, result, cancel = false) => {
        if (this.countTask !== task) return false;
        this.countTask = null;
        this.finishCount = null;
        clearTimeout(timeout);
        subscriptions.dispose();
        const stopped = cancel ? task.cancel() : task.terminate();
        if (error) reject(error);
        else resolve(result);
        return stopped;
      };
      const timeout = setTimeout(
        () => finish(codeError("TIMEOUT", "Count timed out."), null, true),
        QUERY_TIMEOUT_MS,
      );
      const subscriptions = new CompositeDisposable(
        task.on("task:cancelled", () => finish(codeError("CANCELLED", "Count cancelled."))),
        task.on("task:failed", (error) => finish(error)),
      );
      this.finishCount = finish;
      try {
        task.start({ path: this.filePath, revision: this.revision, request: payload }, (reply) => {
          if (reply?.ok) finish(null, reply.result);
          else finish(toError(reply?.error));
        });
      } catch (error) {
        finish(error);
      }
    });
  }

  cancelQuery() {
    return this.finishQuery?.(null, true) || false;
  }

  cancelCount() {
    return this.finishCount?.(codeError("CANCELLED", "Count cancelled."), null, true) || false;
  }

  onDidChangeDatabase(callback) {
    return this.emitter.on("did-change-database", callback);
  }

  onDidFail(callback) {
    return this.emitter.on("did-fail", callback);
  }

  stopBrowseTask() {
    clearTimeout(this.watchdog);
    this.watchdog = null;
    const task = this.task;
    this.task = null;
    this.taskSubscriptions?.dispose();
    this.taskSubscriptions = null;
    task?.terminate();
  }

  suspend() {
    // Queued requests otherwise wait indefinitely or run against a later
    // worker when the database reappears.
    this.rejectAll(codeError("SUSPENDED"));
    this.stopBrowseTask();
  }

  resume() {
    if (!this.task && !this.destroyed) {
      this.startBrowseTask();
      return true;
    }
    return false;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cancelQuery();
    this.cancelCount();
    this.stopBrowseTask();
    this.rejectAll(codeError("DESTROYED"));
    this.emitter.dispose();
  }
}

function codeError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function toError(dto = {}) {
  const error = codeError(dto.code || "SQLITE_ERROR", dto.message || "SQLite request failed.");
  error.sqliteCode = dto.sqliteCode;
  error.sqliteName = dto.sqliteName;
  return error;
}

module.exports = { BrowseClient, BROWSE_WATCHDOG_MS, QUERY_TIMEOUT_MS, codeError };
