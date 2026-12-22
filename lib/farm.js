const { BOARD } = require("../config");
const { DEBUG_UNEXPECTED_FILE, DEBUG_SCAN_FAIL_FILE } = require("./paths");
const {
    sleep,
    createExitWatcher,
    clickScreenPoint,
    enterSolution
} = require("./input");
const {
    DEFAULT_TIMING,
    SAME_BOARD_MAX_DIFF,
    loadCalibration,
    captureScreenBuffer,
    saveDebugScreenshot,
    assertGameWindowOpen,
    detectCompletionScreen,
    isBoardVisible,
    computeBoardFingerprint,
    boardDifference,
    classifyScreen
} = require("./screen");

async function waitForBoardVisible({
    calibration,
    boardRect,
    timeoutMs,
    pollMs,
    consecutiveNeeded = 2,
    prevFingerprint = null,
    requireTransition = false,
    signal
}) {
    const start = Date.now();
    let streak = 0;
    let sawCompletionClear = !requireTransition;
    let lastScreen = null;
    let lastState = "unknown";

    while (Date.now() - start <= timeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(calibration);
        lastScreen = await captureScreenBuffer();

        const classified = await classifyScreen(lastScreen, calibration, boardRect);
        lastState = classified.state;

        if (classified.state !== "completion") {
            sawCompletionClear = true;
        }

        if (classified.state === "board" && sawCompletionClear) {
            const fp = await computeBoardFingerprint(lastScreen, boardRect);
            const diff = prevFingerprint ? boardDifference(prevFingerprint, fp) : Infinity;

            if (diff >= SAME_BOARD_MAX_DIFF) {
                streak++;
                if (streak >= consecutiveNeeded) {
                    return { screenBuffer: lastScreen, fingerprint: fp, diff };
                }
            } else {
                streak = 0;
                console.log(
                    `Board still matches previous puzzle (diff=${diff.toFixed(2)}); waiting...`
                );
            }
        } else {
            streak = 0;
        }

        await sleep(pollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    throw new Error(
        `Timed out after ${timeoutMs} ms waiting for an active Sudoku board ` +
        `(last screen state: ${lastState}).`
    );
}

async function waitForCompletionScreen({
    calibration,
    timeoutMs,
    pollMs,
    signal
}) {
    const start = Date.now();
    let streak = 0;
    let lastScreen = null;

    while (Date.now() - start <= timeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(calibration);
        lastScreen = await captureScreenBuffer();

        const detection = await detectCompletionScreen(lastScreen, calibration);
        if (detection.visible) {
            streak++;
            if (streak >= 2) {
                return { screenBuffer: lastScreen, detection };
            }
        } else {
            streak = 0;
        }

        await sleep(pollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    throw new Error(
        `Timed out after ${timeoutMs} ms waiting for the completion screen ` +
        "(Congratulations / Done / Play Again)."
    );
}

async function waitForNewBoardAfterPlayAgain({
    calibration,
    boardRect,
    prevFingerprint,
    timing,
    signal
}) {
    const start = Date.now();
    const retryAfterMs = Math.min(4000, Math.round(timing.newBoardTimeoutMs * 0.4));
    let retriedClick = false;
    let sawCompletionClear = false;
    let streak = 0;
    let lastScreen = null;
    let lastState = "unknown";

    while (Date.now() - start <= timing.newBoardTimeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(calibration);
        lastScreen = await captureScreenBuffer();

        const classified = await classifyScreen(lastScreen, calibration, boardRect);
        lastState = classified.state;

        if (classified.state !== "completion") {
            sawCompletionClear = true;
        } else if (!retriedClick && Date.now() - start >= retryAfterMs) {
            // Safe single retry only if the exact completion modal is still up
            retriedClick = true;
            const { centerX, centerY } = classified.completion.playAgain;
            console.log(
                `Completion screen still visible — retrying Play Again at (${centerX}, ${centerY}).`
            );
            await clickScreenPoint(centerX, centerY, { signal });
        }

        if (classified.state === "board" && sawCompletionClear) {
            const fp = await computeBoardFingerprint(lastScreen, boardRect);
            const diff = boardDifference(prevFingerprint, fp);

            if (diff >= SAME_BOARD_MAX_DIFF) {
                streak++;
                if (streak >= 2) {
                    return {
                        screenBuffer: lastScreen,
                        fingerprint: fp,
                        diff,
                        elapsedMs: Date.now() - start
                    };
                }
            } else {
                streak = 0;
                console.log(
                    `Board still matches previous puzzle (diff=${diff.toFixed(2)}); waiting...`
                );
            }
        } else {
            streak = 0;
        }

        await sleep(timing.newBoardPollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }

    throw new Error(
        `Timed out after ${timing.newBoardTimeoutMs} ms waiting for the next puzzle ` +
        `after clicking Play Again (last screen state: ${lastState}).`
    );
}

async function runFarmLoop({
    gameName,
    mode,
    targetCount = 1,
    dryRun = false,
    stopKey = "Escape",
    delays,
    focusDelayMs = 3000,
    solvePuzzle
}) {
    if (mode === "n") {
        await solvePuzzle({ game: 1, attempt: 1, signal: null });
        console.log("\nSolve-only mode selected. No digits were entered.");
        return;
    }

    const farming = targetCount > 1 && !dryRun;
    const calibration = loadCalibration({ required: farming });
    const timing = calibration?.timing || DEFAULT_TIMING;
    const boardRect = calibration?.boardRect || BOARD;
    const hasVisualSafety = Boolean(calibration?.banner && calibration?.playAgain);

    const watcher = dryRun ? null : createExitWatcher(stopKey);
    const signal = watcher?.signal || null;

    let completedCount = 0;
    let prevFingerprint = null;

    try {
        for (let game = 1; game <= targetCount; game++) {
            if (signal?.aborted) break;

            if (targetCount > 1) {
                console.log(`\n========== ${gameName} Game ${game}/${targetCount} ==========`);
            }

            if (!dryRun) {
                await assertGameWindowOpen(calibration);

                if (hasVisualSafety) {
                    const initial = await waitForBoardVisible({
                        calibration,
                        boardRect,
                        timeoutMs: game === 1 ? 5000 : timing.newBoardTimeoutMs,
                        pollMs: timing.newBoardPollMs,
                        consecutiveNeeded: game === 1 ? 1 : 2,
                        prevFingerprint: game === 1 ? null : prevFingerprint,
                        signal
                    });

                    if (!initial || signal?.aborted) break;
                    prevFingerprint = initial.fingerprint;
                } else {
                    const snap = await captureScreenBuffer();
                    const check = await isBoardVisible(snap, boardRect);
                    if (!check.visible) {
                        await saveDebugScreenshot(snap, DEBUG_UNEXPECTED_FILE);
                        throw new Error(
                            "Active Sudoku board not visible at configured BOARD coordinates " +
                            `(lines: ${check.verticalLines}V/${check.horizontalLines}H).`
                        );
                    }
                    prevFingerprint = await computeBoardFingerprint(snap, boardRect);
                }
            }

            // Solve with at most 1 retry if capture/scan fails while the board is still up
            let solved;
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    solved = await solvePuzzle({ game, attempt, signal });
                    break;
                } catch (err) {
                    if (signal?.aborted || attempt === 2 || dryRun) {
                        if (!signal?.aborted && !dryRun) {
                            const snap = await captureScreenBuffer();
                            await saveDebugScreenshot(snap, DEBUG_SCAN_FAIL_FILE);
                        }
                        throw err;
                    }

                    console.warn(
                        `Solve attempt ${attempt} failed (${err.message}). ` +
                        "Verifying board and retrying once..."
                    );

                    await sleep(1000, signal);
                    await assertGameWindowOpen(calibration);

                    const retrySnap = await captureScreenBuffer();
                    const retryState = await classifyScreen(retrySnap, calibration, boardRect);
                    if (retryState.state !== "board") {
                        await saveDebugScreenshot(retrySnap, DEBUG_UNEXPECTED_FILE);
                        throw new Error(
                            `Cannot retry scan: screen is now "${retryState.state}".`
                        );
                    }
                }
            }

            if (signal?.aborted) break;

            console.log("\nBrowser closed. Preparing to enter the solution...");
            if (!dryRun) {
                await sleep(timing.afterBrowserCloseMs, signal);
                if (signal?.aborted) break;

                await assertGameWindowOpen(calibration);
                if (hasVisualSafety) {
                    await waitForBoardVisible({
                        calibration,
                        boardRect,
                        timeoutMs: 3000,
                        pollMs: 300,
                        consecutiveNeeded: 1,
                        signal
                    });
                }
            }

            const onSafetyCheck = hasVisualSafety
                ? async ({ remaining }) => {
                      await assertGameWindowOpen(calibration);
                      let snap = await captureScreenBuffer();
                      let classified = await classifyScreen(snap, calibration, boardRect);

                      if (classified.state === "unknown") {
                          await sleep(350, signal);
                          if (signal?.aborted) return "continue";
                          snap = await captureScreenBuffer();
                          classified = await classifyScreen(snap, calibration, boardRect);
                      }

                      if (classified.state === "board") {
                          return "continue";
                      }

                      if (classified.state === "completion" && remaining <= 2) {
                          return "complete";
                      }

                      await saveDebugScreenshot(snap, DEBUG_UNEXPECTED_FILE);
                      throw new Error(
                          `Safety stop: unexpected screen state "${classified.state}" ` +
                          `with ${remaining} cell(s) remaining.`
                      );
                  }
                : null;

            const entryResult = await enterSolution(
                solved.original,
                solved.solution,
                {
                    mode,
                    dryRun,
                    stopKey,
                    signal,
                    focusDelayMs: game === 1 ? focusDelayMs : Math.min(focusDelayMs, 800),
                    safetyCheckEvery: hasVisualSafety ? timing.safetyCheckEveryCells : 0,
                    onSafetyCheck,
                    ...delays
                }
            );

            if (dryRun) {
                console.log("\nDry run mode: stopping after 1 preview.");
                break;
            }

            if (entryResult.aborted || signal?.aborted) break;

            if (!farming) {
                completedCount++;
                break;
            }

            // Confirm the puzzle actually transitioned to the completion screen
            await sleep(timing.afterLastDigitWaitMs, signal);
            if (signal?.aborted) break;

            await waitForCompletionScreen({
                calibration,
                timeoutMs: timing.completionTimeoutMs,
                pollMs: timing.completionPollMs,
                signal
            });

            completedCount++;
            console.log(`Progress: ${completedCount}/${targetCount} completed.`);

            if (completedCount >= targetCount || signal?.aborted) break;

            // Pause briefly for completion animations, re-verify button, then click
            await sleep(timing.afterCompletionSettleMs, signal);
            if (signal?.aborted) break;

            await assertGameWindowOpen(calibration);
            const ready = await waitForCompletionScreen({
                calibration,
                timeoutMs: 4000,
                pollMs: timing.completionPollMs,
                signal
            });

            if (!ready || signal?.aborted) break;

            const { centerX, centerY } = ready.detection.playAgain;
            console.log(`Clicking Play Again at (${centerX}, ${centerY})...`);
            await clickScreenPoint(centerX, centerY, { signal });

            const nextBoard = await waitForNewBoardAfterPlayAgain({
                calibration,
                boardRect,
                prevFingerprint,
                timing,
                signal
            });

            if (!nextBoard || signal?.aborted) break;

            console.log(
                `Next puzzle detected in ${nextBoard.elapsedMs} ms ` +
                `(board diff=${nextBoard.diff.toFixed(2)}).`
            );
            prevFingerprint = nextBoard.fingerprint;

            await sleep(
                timing.afterNewBoardSettleMs + timing.betweenGamesDelayMs,
                signal
            );
        }
    } finally {
        watcher?.stop();
    }

    if (!dryRun && targetCount > 1) {
        console.log(`\nFarm session ended: ${completedCount}/${targetCount} completed.`);
    }
}

module.exports = {
    runFarmLoop
};