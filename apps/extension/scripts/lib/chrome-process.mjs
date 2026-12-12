function hasExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function waitForExit(proc, timeoutMs) {
  if (hasExited(proc)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      proc.off("exit", onExit);
      resolve(hasExited(proc));
    }, timeoutMs);
    proc.once("exit", onExit);
  });
}

/** Wait for our Chrome child to exit before closing its log or reusing its port. */
export async function terminateChromeProcess(proc) {
  if (!proc?.pid || hasExited(proc)) return;

  // ChildProcess.killed only reports whether a signal was sent successfully.
  proc.kill("SIGTERM");
  if (await waitForExit(proc, 5_000)) return;

  proc.kill("SIGKILL");
  if (!(await waitForExit(proc, 2_000))) {
    throw new Error(`Chrome process ${proc.pid} did not exit after SIGKILL`);
  }
}
