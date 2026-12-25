const readline = require("readline");
const { SKIP_ANIMATIONS = true } = require("./config");
const { DEBUG_UNEXPECTED_FILE } = require("./lib/paths");
const {
    sleep,
    createExitWatcher,
    clickScreenPoint,
    enterSolution
} = require("./lib/input");
const {
    DEFAULT_TIMING,
    loadCalibration,
    captureScreenBuffer,
    saveDebugScreenshot,
    assertGameWindowOpen,
    isBoardVisible,
    computeBoardFingerprint,
    resolveBoardRect,
    ensureActiveBoardRect
} = require("./lib/screen");
const {
    DEBUG_DAILY_MODE_FILE,
    loadDailyCalibration,
    rectCenter,
    getMenuFocusPoint,
    detectDailyMenuFrame,
    detectActiveTab,
    scanCalendarIncompleteDays,
    scanDayPanels,
    getCalendarLayout,
    detectActiveBoardMode,
    detectDailyRequirement,
    buildTargetedEntryPlan,
    enterTargetedSolution,
    detectDailyCompletionScreen,
    clickToSkipDailyAnimation,
    waitForDailyCompletionOrRepair,
    waitForBoardOrDailyMenu
} = require("./lib/daily-flow");
const {
    startLogSession,
    formatDuration,
    logBanner,
    logSubHeader,
    logFooter
} = require("./lib/logger");

// Wire these three adapters to your exported helpers in classic.js, irregular.js, and ice.js.
// See Step 4 for the exact guarded export snippet to add to each file.
const SOLVER_ADAPTERS = {
    classic: {
        label: "Classic",
        targetedEntry: true,
        async solveOnly({ signal, timing }) {
            const classic = require("./classic");
            if (typeof classic.solveClassicPuzzle !== "function") {
                throw new Error(
                    "classic.js must export { solveClassicPuzzle, DELAYS }."
                );
            }
            const solved = await classic.solveClassicPuzzle({ signal });
            return {
                original: solved.original,
                solution: solved.solution,
                mask: null,
                delays: resolveDailyEntryDelays(classic.DELAYS, timing)
            };
        }
    },
    irregular: {
        label: "Irregular",
        targetedEntry: true,
        async solveOnly({ signal, timing }) {
            const irregular = require("./irregular");
            if (typeof irregular.solveIrregularPuzzle !== "function") {
                throw new Error(
                    "irregular.js must export { solveIrregularPuzzle, DELAYS }."
                );
            }
            const solved = await irregular.solveIrregularPuzzle({ signal });
            return {
                original: solved.original,
                solution: solved.solution,
                mask: solved.mask || null,
                delays: resolveDailyEntryDelays(irregular.DELAYS, timing)
            };
        }
    },
    ice: {
        label: "Ice Breaker",
        targetedEntry: false,
        async solveAndEnter({ signal, calibration, timing, boardRect }) {
            const ice = require("./ice");
            if (typeof ice.runDailyIceBreaker !== "function") {
                throw new Error(
                    "ice.js must export { runDailyIceBreaker }."
                );
            }
            const result = await ice.runDailyIceBreaker({
                signal,
                calibration,
                timing,
                boardRect
            });
            return {
                queue: Array.isArray(result?.queue) ? result.queue : [],
                solution: Array.isArray(result?.solution) ? result.solution : null,
                aborted: Boolean(result?.aborted || signal?.aborted)
            };
        }
    }
};

function resolveDailyEntryDelays(baseDelays = {}, timing = {}) {
    const out = {
        moveDelayMs: baseDelays.moveDelayMs ?? 0,
        clickHoldMs: baseDelays.clickHoldMs ?? 0,
        clickToTypeDelayMs: baseDelays.clickToTypeDelayMs ?? 100,
        keyPressDelayMs: baseDelays.keyPressDelayMs ?? 80,
        cellDelayMs: baseDelays.cellDelayMs ?? 100
    };

    const master = timing?.farmDelayMs;
    if (typeof master === "number" && Number.isFinite(master) && master >= 0) {
        const ms = Math.round(master);
        out.clickToTypeDelayMs = ms;
        out.keyPressDelayMs = ms;
        out.cellDelayMs = ms;
    }

    return out;
}

function shiftRect(rect, offset = { dx: 0, dy: 0 }) {
    if (!rect) return rect;
    return {
        ...rect,
        left: Math.round(rect.left + offset.dx),
        top: Math.round(rect.top + offset.dy)
    };
}

function shiftPoint(point, offset = { dx: 0, dy: 0 }) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
    return {
        x: Math.round(point.x + offset.dx),
        y: Math.round(point.y + offset.dy)
    };
}

function shiftPanels(panels, offset) {
    if (!panels) return panels;
    const out = {};
    for (const [mode, rect] of Object.entries(panels)) {
        out[mode] = shiftRect(rect, offset);
    }
    return out;
}

function getMenuClickOptions(dailyCal, signal) {
    return {
        moveDelayMs: dailyCal.timing.menuClickMoveDelayMs ?? 50,
        clickHoldMs: dailyCal.timing.menuClickHoldMs ?? 50,
        signal
    };
}

async function computeWindowOffset(snap, dailyCal) {
    const liveMenu = await detectDailyMenuFrame(snap);
    if (!liveMenu || !dailyCal.menuFrameRect) {
        return { dx: 0, dy: 0, found: Boolean(liveMenu) };
    }

    const dx = Math.round(liveMenu.menuFrameRect.left - dailyCal.menuFrameRect.left);
    const dy = Math.round(liveMenu.menuFrameRect.top - dailyCal.menuFrameRect.top);
    const dw = Math.abs(liveMenu.menuFrameRect.width - dailyCal.menuFrameRect.width);
    const dh = Math.abs(liveMenu.menuFrameRect.height - dailyCal.menuFrameRect.height);

    if (dw > 20 || dh > 20) {
        console.warn(
            `Warning: Daily Challenge window size changed since calibration ` +
            `(calibrated ${dailyCal.menuFrameRect.width}x${dailyCal.menuFrameRect.height}, ` +
            `live ${liveMenu.menuFrameRect.width}x${liveMenu.menuFrameRect.height}). ` +
            "Re-run `node calibrate-daily.js` if clicks miss."
        );
    } else if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        console.log(`Detected menu window shift (dx=${dx}, dy=${dy}); adjusting click coordinates.`);
    }

    return { dx, dy, found: true };
}

async function ensureCalendarTab(dailyCal, signal, { focusWindow = true } = {}) {
    let snap = await captureScreenBuffer();
    const offset = await computeWindowOffset(snap, dailyCal);
    const menuFrameRect = shiftRect(dailyCal.menuFrameRect, offset);
    const calTab = shiftRect(dailyCal.calendarTab, offset);
    const dayTab = shiftRect(dailyCal.selectedDayTab, offset);
    const gridRect = shiftRect(dailyCal.calendarGridRect, offset);
    const panels = shiftPanels(dailyCal.panels, offset);
    const focusPoint = getMenuFocusPoint(
        {
            ...dailyCal,
            focusClickPoint: shiftPoint(dailyCal.focusClickPoint, offset)
        },
        menuFrameRect,
        calTab
    );
    const clickOpts = getMenuClickOptions(dailyCal, signal);

    if (focusWindow && focusPoint) {
        console.log(`Focusing game window at (${focusPoint.x}, ${focusPoint.y})...`);
        await clickScreenPoint(focusPoint.x, focusPoint.y, clickOpts);
        await sleep(dailyCal.timing.afterFocusClickDelayMs ?? 300, signal);
        if (signal?.aborted) {
            return { snap, offset, menuFrameRect, calTab, dayTab, gridRect, panels, focusPoint };
        }
        snap = await captureScreenBuffer();
    }

    let active = await detectActiveTab(snap, {
        selectedDayTab: dayTab,
        calendarTab: calTab
    });

    for (let attempt = 1; attempt <= 2 && active !== "calendar"; attempt++) {
        if (signal?.aborted) break;
        const { x, y } = rectCenter(calTab);
        console.log(`Switching to Calendar tab at (${x}, ${y})...`);
        await clickScreenPoint(x, y, clickOpts);
        await sleep(dailyCal.timing.tabSwitchWaitMs ?? 600, signal);
        if (signal?.aborted) break;

        snap = await captureScreenBuffer();
        active = await detectActiveTab(snap, {
            selectedDayTab: dayTab,
            calendarTab: calTab
        });
    }

    if (!signal?.aborted && active !== "calendar") {
        await saveDebugScreenshot(snap, DEBUG_DAILY_MODE_FILE);
        throw new Error(
            `Could not verify Calendar tab is active (detected "${active}"; saved ${DEBUG_DAILY_MODE_FILE}).`
        );
    }

    return { snap, offset, menuFrameRect, calTab, dayTab, gridRect, panels, focusPoint };
}

async function skipPanelLaunchAnimation({
    calibration,
    dailyCal,
    timing,
    boardRect,
    label,
    signal
}) {
    const initialDelayMs = Math.max(
        0,
        dailyCal.timing.panelLaunchSkipDelayMs ?? timing?.playAgainSkipDelayMs ?? 350
    );
    const clicks = Math.max(
        0,
        dailyCal.timing.panelLaunchSkipClicks ?? timing?.playAgainSkipClicks ?? 2
    );
    const clickGapMs = Math.max(
        0,
        dailyCal.timing.panelLaunchSkipClickGapMs ?? timing?.playAgainSkipClickGapMs ?? 250
    );
    const animWaitTimeoutMs = Math.max(
        500,
        dailyCal.timing.panelLaunchAnimWaitTimeoutMs ?? 2500
    );

    if (clicks <= 0 || signal?.aborted) return false;

    if (initialDelayMs > 0) {
        await sleep(initialDelayMs, signal);
        if (signal?.aborted) return false;
    }

    // Confirm the Daily Challenge menu has cleared before clicking the board skip point,
    // so a dropped panel click cannot accidentally click the Classic panel underneath.
    const start = Date.now();
    let menuCleared = false;
    while (Date.now() - start <= animWaitTimeoutMs) {
        if (signal?.aborted) return false;

        await assertGameWindowOpen(calibration);
        const snap = await captureScreenBuffer();
        const menu = await detectDailyMenuFrame(snap);
        if (!menu) {
            menuCleared = true;
            break;
        }

        await sleep(150, signal);
    }

    if (!menuCleared) {
        console.log(
            "  Daily Challenge menu still visible; skipping animation clicks for now."
        );
        return false;
    }

    await clickToSkipDailyAnimation({
        calibration,
        boardRect,
        initialDelayMs: 0,
        clicks,
        clickGapMs,
        afterDelayMs: 0,
        label,
        signal
    });
    return true;
}

function formatDayLabel(monthName, day, isEstimated = false) {
    if (!day) return "unknown date";
    return isEstimated ? `${monthName} ${day} (est.)` : `${monthName} ${day}`;
}

async function solveEnterAndWaitTargeted({
    adapter,
    initialBoardSnap,
    calibration,
    dailyCal,
    timing,
    boardRect,
    signal
}) {
    logSubHeader("Requirement Detection & Solve");

    let requirement = await detectDailyRequirement(
        initialBoardSnap,
        calibration,
        dailyCal,
        boardRect,
        { saveDebugOnFail: false }
    );

    if (requirement.found) {
        const lowConfNote =
            typeof requirement.confidence === "number" && requirement.confidence < 0.7
                ? " [LOW CONFIDENCE]"
                : "";
        console.log(
            `  Requirement detected: ${requirement.rawText} (conf=${requirement.confidence})${lowConfNote}`
        );
    }

    const solved = await adapter.solveOnly({ signal, timing });
    if (signal?.aborted) return null;

    await sleep(timing.afterBrowserCloseMs ?? 300, signal);
    if (signal?.aborted) return null;
    await assertGameWindowOpen(calibration);

    // Re-read after Chrome closes if initial read failed
    if (!requirement.found) {
        const postCloseSnap = await captureScreenBuffer();
        requirement = await detectDailyRequirement(
            postCloseSnap,
            calibration,
            dailyCal,
            boardRect,
            { saveDebugOnFail: true }
        );

        if (requirement.found) {
            const lowConfNote =
                typeof requirement.confidence === "number" && requirement.confidence < 0.7
                    ? " [LOW CONFIDENCE]"
                    : "";
            console.log(
                `  Requirement detected (post-close): ${requirement.rawText} (conf=${requirement.confidence})${lowConfNote}`
            );
        } else {
            console.warn(
                `  Warning: could not parse requirement bar (${requirement.reason}). ` +
                "Saved debug-daily-requirement.png; falling back to full-board order with early stop."
            );
        }
    }

    if (
        adapter.label === "Irregular" &&
        (requirement.type === "blocks" || requirement.type === "regions") &&
        (!Array.isArray(solved.mask) || solved.mask.length !== 81)
    ) {
        throw new Error(
            "Irregular mode returned no region mask; update irregular.js to return { original, solution, mask }."
        );
    }

    const workingOriginal = [...solved.original];
    const enteredLabels = new Set();
    const enteredQueue = [];
    let totalRepairs = 0;

    for (let round = 0; round < 12; round++) {
        if (signal?.aborted) return null;

        const plan = buildTargetedEntryPlan(workingOriginal, solved.solution, requirement, {
            mask: solved.mask,
            skipGroups: enteredLabels
        });

        let groupsToEnter = plan.primaryGroups;
        if (groupsToEnter.length === 0) {
            throw new Error(
                "All board cells appear entered, but Daily Challenge completion screen never appeared."
            );
        }

        // After the first round, add one extra group at a time if we need more cells
        if (round > 0 && requirement.found && requirement.needed >= 1) {
            groupsToEnter = plan.primaryGroups.slice(0, requirement.needed);
        } else if (round > 0) {
            groupsToEnter = plan.primaryGroups.slice(0, 1);
        }

        const totalRoundCells = groupsToEnter.reduce((sum, g) => sum + g.cells.length, 0);
        const groupDesc = groupsToEnter
            .map(g => `${g.label}(${g.cells.length})`)
            .join(", ");

        logSubHeader(`Round ${round + 1}: Entry (${plan.strategy})`);
        console.log(`  Groups: ${groupDesc} [${totalRoundCells} cell(s)]`);

        const entry = await enterTargetedSolution({
            groups: groupsToEnter,
            calibration,
            boardRect,
            delays: solved.delays,
            safetyCheckEvery: timing.safetyCheckEveryCells ?? 8,
            focusDelayMs: round === 0 ? 600 : 0,
            signal
        });

        if (entry.aborted || signal?.aborted) return null;

        for (const label of entry.enteredLabels) {
            if (label !== "ALL") enteredLabels.add(label);
        }
        for (const cell of entry.enteredQueue) {
            workingOriginal[cell.index] = cell.digit;
            if (!enteredQueue.some(c => c.index === cell.index)) {
                enteredQueue.push(cell);
            }
        }

        const hasMoreGroups =
            plan.backupGroups.length > 0 ||
            groupsToEnter.length < plan.primaryGroups.length;

        const completion = await waitForDailyCompletionOrRepair({
            calibration,
            dailyCal,
            boardRect,
            queue: enteredQueue,
            solution: solved.solution,
            returnOnFilledBoard: hasMoreGroups && !entry.completedEarly,
            skipInitialAnimation: !entry.completedEarly,
            timing,
            skipAnimations: SKIP_ANIMATIONS,
            signal
        });

        if (!completion || signal?.aborted) return null;
        totalRepairs += completion.repairsDone || 0;

        if (completion.action !== "need_more_cells") {
            return { ...completion, repairsDone: totalRepairs };
        }

        // Board is still active and all entered cells are filled: re-read requirement bar
        console.log("  Board still active after targeted cells; re-reading requirement bar...");
        const updatedReq = await detectDailyRequirement(
            completion.screenBuffer,
            calibration,
            dailyCal,
            boardRect,
            { saveDebugOnFail: false }
        );

        if (updatedReq.found && updatedReq.needed > 0) {
            console.log(`  Updated requirement: ${updatedReq.rawText}`);
            requirement = updatedReq;
        } else {
            console.warn(
                `  Could not re-read updated requirement (${updatedReq.reason || "unknown"}); advancing by 1 group.`
            );
            requirement = { ...requirement, needed: 1 };
        }
    }

    throw new Error("Exceeded maximum targeted-entry rounds without reaching Daily Challenge completion.");
}

const MEDAL_DAY_TARGETS = {
    b: { name: "Bronze", days: 4 },
    s: { name: "Silver", days: 11 },
    g: { name: "Gold", days: 20 }
};

const DEFAULT_MAX_FAILED_PUZZLE_RETRIES = 3;

function isFailedChallengeResult(result) {
    return Boolean(
        result &&
        (result.action === "retry_failed" ||
            result.action === "failed" ||
            result.failed === true)
    );
}

async function resolveCalibrationAndBoard(
    screenBuffer,
    calibration,
    boardRect,
    label = "Daily Challenge board",
    { required = true } = {}
) {
    const ensured = await ensureActiveBoardRect(screenBuffer, calibration, boardRect, {
        persist: true,
        label
    });

    if (!ensured.found && required) {
        await saveDebugScreenshot(screenBuffer, DEBUG_UNEXPECTED_FILE);
        throw new Error(
            "Could not locate the Sudoku board on screen. Ensure the game board is visible " +
            "(not minimized or covered), or run `node calibrate.js` to recalibrate."
        );
    }

    return {
        found: ensured.found,
        shifted: ensured.shifted,
        calibration: ensured.calibration || calibration,
        boardRect: ensured.boardRect
    };
}

async function waitForFailedPuzzleRetryTransition({
    failureResult,
    calibration,
    dailyCal,
    boardRect,
    clickOpts,
    timing,
    signal
}) {
    const retryBtn = failureResult?.actionButton;
    if (!retryBtn || !Number.isFinite(retryBtn.centerX) || !Number.isFinite(retryBtn.centerY)) {
        throw new Error(
            "Challenge failed, but no retry Play button coordinates were returned. " +
            "Update lib/daily-flow.js to return actionButton for Challenge Incomplete."
        );
    }

    let activeCal = calibration;
    let activeBoard = boardRect;
    const totalTimeoutMs = Math.max(
        timing.newBoardTimeoutMs ?? 4000,
        dailyCal.timing.panelLaunchTimeoutMs ?? 12000
    );
    const pollMs = timing.newBoardPollMs ?? 350;
    const maxClicks = 3;
    let clicksDone = 0;
    let lastClickAt = 0;
    let lastSkipAt = 0;
    let boardStreak = 0;
    let lastRelocateAt = Date.now();
    let lastScreen = null;
    const start = Date.now();

    const clickRetry = async () => {
        clicksDone++;
        lastClickAt = Date.now();
        console.log(
            `Clicking retry Play at (${retryBtn.centerX}, ${retryBtn.centerY})` +
            (clicksDone > 1 ? ` [retry ${clicksDone}/${maxClicks}]` : "") +
            "..."
        );
        await clickScreenPoint(retryBtn.centerX, retryBtn.centerY, clickOpts);
        await sleep(350, signal);
    };

    await clickRetry();
    if (signal?.aborted) return null;

    while (Date.now() - start <= totalTimeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(activeCal);
        lastScreen = await captureScreenBuffer();

        const board = await isBoardVisible(lastScreen, activeBoard);
        if (board.visible) {
            boardStreak++;
            if (boardStreak >= 2) {
                const fp = await computeBoardFingerprint(lastScreen, activeBoard);
                return {
                    screenBuffer: lastScreen,
                    fingerprint: fp,
                    calibration: activeCal,
                    boardRect: activeBoard
                };
            }
            await sleep(pollMs, signal);
            continue;
        }
        boardStreak = 0;

        if (Date.now() - lastRelocateAt >= 2000) {
            lastRelocateAt = Date.now();
            const ensured = await ensureActiveBoardRect(
                lastScreen,
                activeCal,
                activeBoard,
                { persist: true, label: "Daily Challenge retry" }
            );
            if (ensured.found && ensured.shifted) {
                activeCal = ensured.calibration;
                activeBoard = ensured.boardRect;
                continue;
            }
        }

        if (clicksDone < maxClicks && Date.now() - lastClickAt >= 2500) {
            const check = await detectDailyCompletionScreen(lastScreen, activeCal, dailyCal);
            if (check.visible && isFailedChallengeResult(check)) {
                await clickRetry();
                continue;
            }
        }

        if (SKIP_ANIMATIONS && Date.now() - lastSkipAt >= 2000) {
            lastSkipAt = Date.now();
            await clickToSkipDailyAnimation({
                calibration: activeCal,
                boardRect: activeBoard,
                actionButton: retryBtn,
                initialDelayMs: 0,
                clicks: timing.playAgainSkipClicks ?? 2,
                clickGapMs: timing.playAgainSkipClickGapMs ?? 250,
                afterDelayMs: 0,
                label: "retry loading animation",
                signal
            });
            continue;
        }

        await sleep(pollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }
    throw new Error(
        `Timed out after ${totalTimeoutMs} ms waiting for puzzle restart after clicking retry Play.`
    );
}

async function launchNextIncompleteFromMenu(
    calibration,
    dailyCal,
    boardRect,
    layout,
    signal,
    timing = {},
    { targetDays = null, medalName = null } = {}
) {
    let activeCal = calibration;
    let activeBoard = boardRect;
    const clickOpts = getMenuClickOptions(dailyCal, signal);
    let { snap: calSnap, calTab, dayTab, gridRect, panels } =
        await ensureCalendarTab(dailyCal, signal, { focusWindow: true });
    if (signal?.aborted) return { status: "aborted" };

    const scan = await scanCalendarIncompleteDays(calSnap, gridRect, layout);
    console.log(
        `Calendar scan (${layout.monthName} 1–${layout.todayDay}): ` +
        `${scan.completedDays.length} completed, ${scan.incompleteDays.length} incomplete` +
        (scan.incompleteDays.length ? ` [${scan.incompleteDays.join(", ")}]` : "")
    );

    if (targetDays !== null) {
        const needed = Math.max(0, targetDays - scan.completedDays.length);
        console.log(
            `Medal target (${medalName}: ${targetDays} total green days): ` +
            `${scan.completedDays.length} completed, ${needed} more needed ` +
            `(${scan.incompleteDays.length} incomplete available).`
        );

        if (needed === 0) {
            return {
                status: "medal_reached",
                completedDays: scan.completedDays.length
            };
        }
    }

    if (scan.incompleteDays.length === 0) {
        return {
            status: "all_done",
            completedDays: scan.completedDays.length
        };
    }

    for (const day of scan.incompleteDays) {
        if (signal?.aborted) return { status: "aborted" };

        const dayEntry = scan.days.find(d => d.day === day);
        const dayCenter = rectCenter(dayEntry.rect);
        console.log(
            `\nSelecting ${layout.monthName} ${day} ` +
            `(row ${dayEntry.rect.row + 1}, col ${dayEntry.rect.col + 1}) ` +
            `at (${dayCenter.x}, ${dayCenter.y})...`
        );
        await clickScreenPoint(dayCenter.x, dayCenter.y, clickOpts);
        const switchStart = Date.now();

        const initialWaitMs = Math.max(0, dailyCal.timing.dateClickWaitMs ?? 700);
        if (initialWaitMs > 0) {
            await sleep(initialWaitMs, signal);
            if (signal?.aborted) return { status: "aborted" };
        }

        const switchTimeoutMs = Math.max(1000, dailyCal.timing.tabSwitchTimeoutMs ?? 3500);
        const fallbackClickMs = Math.max(500, dailyCal.timing.tabSwitchFallbackClickMs ?? 1500);
        let retriedDateClick = false;
        let activeTab = "unknown";
        let daySnap = null;

        while (Date.now() - switchStart <= switchTimeoutMs) {
            if (signal?.aborted) return { status: "aborted" };

            daySnap = await captureScreenBuffer();
            activeTab = await detectActiveTab(daySnap, {
                selectedDayTab: dayTab,
                calendarTab: calTab
            });

            if (activeTab === "selected_day") {
                break;
            }

            if (
                !retriedDateClick &&
                activeTab === "calendar" &&
                Date.now() - switchStart >= fallbackClickMs
            ) {
                retriedDateClick = true;
                console.log(
                    `  Still on Calendar tab after ${Date.now() - switchStart} ms; ` +
                    `retrying ${layout.monthName} ${day} click at (${dayCenter.x}, ${dayCenter.y})...`
                );
                await clickScreenPoint(dayCenter.x, dayCenter.y, clickOpts);
                await sleep(initialWaitMs || 600, signal);
                continue;
            }

            await sleep(250, signal);
        }

        if (activeTab !== "selected_day") {
            await saveDebugScreenshot(daySnap, DEBUG_DAILY_MODE_FILE);
            throw new Error(
                `Did not switch to Selected Date tab after clicking ${layout.monthName} ${day} ` +
                `(last tab state: ${activeTab}; saved ${DEBUG_DAILY_MODE_FILE}).`
            );
        }

        const afterDateDelayMs = Math.max(0, dailyCal.timing.afterDateToPanelDelayMs ?? 600);
        if (afterDateDelayMs > 0) {
            await sleep(afterDateDelayMs, signal);
            if (signal?.aborted) return { status: "aborted" };
            daySnap = await captureScreenBuffer();
        }

        const panelStates = await scanDayPanels(daySnap, panels);
        const nextPanel = panelStates.find(p => !p.completed);

        if (!nextPanel) {
            console.log(`  ${layout.monthName} ${day}: all 3 panels show completed ribbon; checking next day.`);
            const backToCal = await ensureCalendarTab(dailyCal, signal, { focusWindow: false });
            if (signal?.aborted) return { status: "aborted" };
            calTab = backToCal.calTab;
            dayTab = backToCal.dayTab;
            gridRect = backToCal.gridRect;
            panels = backToCal.panels;
            continue;
        }

        const remaining = panelStates.filter(p => !p.completed).map(p => p.mode);
        const pCenter = rectCenter(nextPanel.rect);
        console.log(
            `  ${layout.monthName} ${day} remaining: [${remaining.join(", ")}]. ` +
            `Launching ${nextPanel.mode} at (${pCenter.x}, ${pCenter.y})...`
        );
        await clickScreenPoint(pCenter.x, pCenter.y, clickOpts);

        const afterPanelDelayMs = Math.max(0, dailyCal.timing.afterPanelClickDelayMs ?? 1000);
        if (SKIP_ANIMATIONS) {
            await skipPanelLaunchAnimation({
                calibration: activeCal,
                dailyCal,
                timing,
                boardRect: activeBoard,
                label: `${nextPanel.mode} loading animation`,
                signal
            });
        } else if (afterPanelDelayMs > 0) {
            await sleep(afterPanelDelayMs, signal);
            if (signal?.aborted) return { status: "aborted" };
        }

        let retriedPanelClick = false;
        let loaded = null;
        try {
            loaded = await waitForBoardOrDailyMenu({
                calibration: activeCal,
                dailyCal,
                boardRect: activeBoard,
                prevFingerprint: null,
                requireBoard: true,
                retryAfterMs: dailyCal.timing.panelRetryAfterMs ?? 4000,
                onMenuStillVisible: async () => {
                    if (retriedPanelClick || signal?.aborted) return false;
                    retriedPanelClick = true;
                    console.log(
                        `  Still on Daily Challenge menu; retrying ${nextPanel.mode} panel click ` +
                        `at (${pCenter.x}, ${pCenter.y})...`
                    );
                    await clickScreenPoint(pCenter.x, pCenter.y, clickOpts);
                    if (SKIP_ANIMATIONS) {
                        await skipPanelLaunchAnimation({
                            calibration: activeCal,
                            dailyCal,
                            timing,
                            boardRect: activeBoard,
                            label: `${nextPanel.mode} loading animation (retry)`,
                            signal
                        });
                    } else if (afterPanelDelayMs > 0) {
                        await sleep(afterPanelDelayMs, signal);
                    }
                    return true;
                },
                timeoutMs: dailyCal.timing.panelLaunchTimeoutMs ?? 12000,
                pollMs: dailyCal.timing.menuPollMs ?? 350,
                signal
            });
        } catch (err) {
            if (signal?.aborted) return { status: "aborted" };
            const fallbackSnap = await captureScreenBuffer();
            const recovered = await resolveCalibrationAndBoard(
                fallbackSnap,
                activeCal,
                activeBoard,
                "Daily Challenge launch",
                { required: false }
            );
            if (!recovered.found) {
                throw new Error(
                    `${err.message} (Auto-detect also found no board — run \`node calibrate.js\` if layout changed.)`
                );
            }
            activeCal = recovered.calibration;
            activeBoard = recovered.boardRect;
            loaded = {
                screenBuffer: fallbackSnap,
                fingerprint: await computeBoardFingerprint(fallbackSnap, activeBoard)
            };
        }

        if (!loaded || signal?.aborted) return { status: "aborted" };
        if (loaded.calibration) activeCal = loaded.calibration;
        if (loaded.boardRect) activeBoard = loaded.boardRect;

        return {
            status: "launched",
            day,
            completedDays: scan.completedDays.length,
            remainingInDay: remaining.length,
            remainingModes: remaining,
            upcomingIncompleteDays: scan.incompleteDays
                .filter(d => d > day)
                .sort((a, b) => a - b),
            expectedMode: nextPanel.mode,
            screenBuffer: loaded.screenBuffer,
            fingerprint: loaded.fingerprint,
            calibration: activeCal,
            boardRect: activeBoard
        };
    }

    return {
        status: "all_done",
        completedDays: scan.completedDays.length
    };
}

async function waitForPlayOrDoneTransition({
    completion,
    calibration,
    dailyCal,
    boardRect,
    prevFingerprint,
    clickOpts,
    timing,
    signal
}) {
    const isPlayNext = completion.action === "play_next";
    const label = isPlayNext ? "Play" : "Done";
    const maxClicks = 3;
    const retryClickAfterMs = 2500;
    const skipRepeatEveryMs = 2000;
    const totalTimeoutMs = Math.max(
        timing.newBoardTimeoutMs ?? 4000,
        dailyCal.timing.panelLaunchTimeoutMs ?? 12000
    );

    let activeCal = calibration;
    let activeBoard = boardRect;
    let activeBtn = completion.actionButton;
    let clicksDone = 0;
    let lastClickAt = 0;
    let lastSkipAt = 0;
    let lastRelocateAt = Date.now();
    let boardStreak = 0;
    let menuStreak = 0;
    let lastScreen = null;
    const start = Date.now();

    const clickAction = async () => {
        clicksDone++;
        lastClickAt = Date.now();
        console.log(
            `Clicking ${label} at (${activeBtn.centerX}, ${activeBtn.centerY})` +
            (clicksDone > 1 ? ` [retry ${clicksDone}/${maxClicks}]` : "") +
            "..."
        );
        await clickScreenPoint(activeBtn.centerX, activeBtn.centerY, clickOpts);
        await sleep(350, signal);
    };

    await clickAction();
    if (signal?.aborted) return null;

    while (Date.now() - start <= totalTimeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(activeCal);
        lastScreen = await captureScreenBuffer();

        // 1. Check Daily Challenge menu first
        const menu = await detectDailyMenuFrame(lastScreen);
        if (menu) {
            menuStreak++;
            boardStreak = 0;
            if (menuStreak >= 2 && Date.now() - lastClickAt >= 2500) {
                return {
                    next: "menu",
                    screenBuffer: lastScreen,
                    menu,
                    calibration: activeCal,
                    boardRect: activeBoard
                };
            }
            await sleep(timing.newBoardPollMs ?? 350, signal);
            continue;
        }
        menuStreak = 0;

        // 2. Check if the new board is visible
        const board = await isBoardVisible(lastScreen, activeBoard);
        if (board.visible) {
            boardStreak++;
            if (boardStreak >= 2) {
                const fp = await computeBoardFingerprint(lastScreen, activeBoard);
                return {
                    next: "board",
                    screenBuffer: lastScreen,
                    fingerprint: fp,
                    diff: Infinity,
                    calibration: activeCal,
                    boardRect: activeBoard
                };
            }
            await sleep(timing.newBoardPollMs ?? 350, signal);
            continue;
        }
        boardStreak = 0;

        // 3. Still on Challenge Complete? Retry clicking Play/Done.
        const stillComplete = await detectDailyCompletionScreen(lastScreen, activeCal, dailyCal);
        if (stillComplete.visible && stillComplete.actionButton) {
            activeBtn = stillComplete.actionButton;
            if (clicksDone < maxClicks && Date.now() - lastClickAt >= retryClickAfterMs) {
                console.log(`  Still on Challenge Complete screen; retrying ${label} click...`);
                await clickAction();
                continue;
            }
            await sleep(timing.newBoardPollMs ?? 350, signal);
            continue;
        }

        // 4. Dialog and menu are gone — periodically check for a shifted/resized board.
        if (isPlayNext && Date.now() - lastRelocateAt >= 2000) {
            lastRelocateAt = Date.now();
            const ensured = await ensureActiveBoardRect(
                lastScreen,
                activeCal,
                activeBoard,
                { persist: true, label: "Play transition" }
            );
            if (ensured.found && ensured.shifted) {
                activeCal = ensured.calibration;
                activeBoard = ensured.boardRect;
                continue;
            }
        }

        // 5. Neither board nor menu is up yet — click skip periodically.
        if (isPlayNext && SKIP_ANIMATIONS && Date.now() - lastSkipAt >= skipRepeatEveryMs) {
            lastSkipAt = Date.now();
            await clickToSkipDailyAnimation({
                calibration: activeCal,
                boardRect: activeBoard,
                actionButton: activeBtn,
                initialDelayMs: 0,
                clicks: timing.playAgainSkipClicks ?? 2,
                clickGapMs: timing.playAgainSkipClickGapMs ?? 250,
                afterDelayMs: 0,
                label: "Play loading animation",
                signal
            });
            continue;
        }

        await sleep(timing.newBoardPollMs ?? 350, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }
    throw new Error(
        `Timed out after ${totalTimeoutMs} ms waiting for next board or Daily Challenge menu.`
    );
}

async function runFullMonthMode({
    calibration,
    dailyCal,
    timing,
    boardRect,
    signal,
    logSession = null,
    targetDays = null,
    medalName = null
}) {
    const fallbackStartedMs = Date.now();
    const getElapsedMs = () =>
        logSession ? logSession.getElapsedMs() : Date.now() - fallbackStartedMs;

    let activeCal = calibration;
    let activeBoardRect = boardRect;

    const layout = getCalendarLayout(new Date());
    const maxPuzzles = layout.todayDay * 3;
    const maxRetries = Math.max(
        0,
        dailyCal.timing?.maxFailedPuzzleRetries ?? DEFAULT_MAX_FAILED_PUZZLE_RETRIES
    );
    const stopKey = "Escape";
    const clickOpts = getMenuClickOptions(dailyCal, signal);
    const goalLabel = targetDays !== null ? `${medalName} (${targetDays} days)` : "Full month";

    logBanner(
        `DAILY CHALLENGE SESSION | ${layout.monthName} 1–${layout.todayDay}, ${layout.year} ` +
        `| Goal: ${goalLabel} | Press ${stopKey} to abort`
    );

    if (targetDays !== null && layout.todayDay < targetDays) {
        console.log(
            `Note: only ${layout.todayDay} day(s) are available so far this month; ` +
            `will complete all available days through ${layout.monthName} ${layout.todayDay}.`
        );
    }

    const startFocusDelayMs = Math.max(0, dailyCal.timing.startFocusDelayMs ?? 1500);
    if (startFocusDelayMs > 0) {
        console.log(
            `Ensure the Daily Challenges screen is visible. Starting in ${(startFocusDelayMs / 1000).toFixed(1)}s...`
        );
        await sleep(startFocusDelayMs, signal);
        if (signal?.aborted) return;
    }

    let completedCount = 0;
    let estimatedCompletedDays = 0;
    let puzzleRetryCount = 0;
    let inPuzzle = false;
    let currentDay = null;
    let remainingInDay = 0;
    let isEstimatedDate = false;
    let upcomingIncompleteDays = [];
    let expectedMode = null;
    let currentBoardSnap = null;
    let prevFingerprint = null;

    while (completedCount < maxPuzzles && !signal?.aborted) {
        if (!inPuzzle) {
            logSubHeader("Menu & Puzzle Launch");
            await assertGameWindowOpen(activeCal);
            const launch = await launchNextIncompleteFromMenu(
                activeCal,
                dailyCal,
                activeBoardRect,
                layout,
                signal,
                timing,
                { targetDays, medalName }
            );

            if (launch.status === "aborted" || signal?.aborted) break;
            if (launch.status === "medal_reached") {
                logBanner(
                    `${medalName.toUpperCase()} MEDAL TARGET REACHED ` +
                    `(${launch.completedDays}/${targetDays} completed days)!`
                );
                break;
            }
            if (launch.status === "all_done") {
                logBanner(
                    `ALL DAILY CHALLENGES THROUGH ${layout.monthName.toUpperCase()} ${layout.todayDay} ARE COMPLETE!`
                );
                break;
            }

            activeCal = launch.calibration || activeCal;
            activeBoardRect = launch.boardRect || activeBoardRect;
            estimatedCompletedDays = launch.completedDays;
            puzzleRetryCount = 0;

            const settleMs =
                (timing.afterNewBoardSettleMs ?? 600) +
                (timing.betweenGamesDelayMs ?? 100);
            if (settleMs > 0) {
                await sleep(settleMs, signal);
                if (signal?.aborted) break;
            }

            inPuzzle = true;
            currentDay = launch.day;
            remainingInDay = launch.remainingInDay;
            isEstimatedDate = false;
            upcomingIncompleteDays = [...(launch.upcomingIncompleteDays || [])];
            expectedMode = launch.expectedMode;
            currentBoardSnap = await captureScreenBuffer();
            prevFingerprint = launch.fingerprint;
        }

        let snap = currentBoardSnap || await captureScreenBuffer();
        const checkedBoard = await resolveCalibrationAndBoard(
            snap,
            activeCal,
            activeBoardRect,
            "Daily Challenge board",
            { required: true }
        );
        activeCal = checkedBoard.calibration;
        activeBoardRect = checkedBoard.boardRect;

        const modeCheck = await detectActiveBoardMode(snap, activeBoardRect, dailyCal.modeThresholds);
        const puzzleNum = completedCount + 1;
        const dayLabel = formatDayLabel(layout.monthName, currentDay, isEstimatedDate);
        const daySlotNote = remainingInDay > 0 ? ` | ${remainingInDay} left on day` : "";
        const retryNote = puzzleRetryCount > 0 ? ` | Retry ${puzzleRetryCount}/${maxRetries}` : "";

        logBanner([
            `PUZZLE #${puzzleNum} | ${dayLabel} | Mode: ${modeCheck.mode.toUpperCase()} ` +
                `(expected: ${expectedMode || "auto-via-Play"})${daySlotNote}${retryNote}`,
            `Script runtime: ${formatDuration(getElapsedMs())}`
        ]);
        console.log(`Mode diagnostics: ${JSON.stringify(modeCheck.diagnostics)}`);

        if (modeCheck.mode === "unknown") {
            await saveDebugScreenshot(snap, DEBUG_DAILY_MODE_FILE);
            throw new Error(
                `Could not confidently identify game mode on board (saved ${DEBUG_DAILY_MODE_FILE}). ` +
                `Diagnostics: ${JSON.stringify(modeCheck.diagnostics)}`
            );
        }

        const adapter = SOLVER_ADAPTERS[modeCheck.mode];
        if (!adapter) {
            throw new Error(`No solver adapter configured for mode "${modeCheck.mode}".`);
        }

        if (expectedMode && expectedMode !== modeCheck.mode) {
            console.warn(
                `Note: panel expected "${expectedMode}", but board detected "${modeCheck.mode}". Using detected mode.`
            );
        }

        let completion;
        if (adapter.targetedEntry) {
            completion = await solveEnterAndWaitTargeted({
                adapter,
                initialBoardSnap: snap,
                calibration: activeCal,
                dailyCal,
                timing,
                boardRect: activeBoardRect,
                signal
            });
        } else {
            logSubHeader(`${adapter.label}: Solve & Enter`);
            const solveResult = await adapter.solveAndEnter({
                signal,
                calibration: activeCal,
                timing,
                boardRect: activeBoardRect
            });
            if (solveResult?.aborted || signal?.aborted) break;

            logSubHeader("Completion Check");
            completion = await waitForDailyCompletionOrRepair({
                calibration: activeCal,
                dailyCal,
                boardRect: activeBoardRect,
                queue: solveResult?.queue || [],
                solution: solveResult?.solution || null,
                timing,
                skipAnimations: SKIP_ANIMATIONS,
                signal
            });
        }

        if (!completion || signal?.aborted) break;

        if (isFailedChallengeResult(completion)) {
            if (puzzleRetryCount >= maxRetries) {
                throw new Error(
                    `Failed ${dayLabel} (${adapter.label}) after ${puzzleRetryCount + 1} attempt(s); stopping.`
                );
            }

            puzzleRetryCount++;
            logFooter(
                `RETRYING PUZZLE | ${dayLabel} | ${adapter.label} | ` +
                `Failed attempt ${puzzleRetryCount}/${maxRetries} (not counted)`
            );

            await sleep(timing.afterCompletionSettleMs ?? 300, signal);
            if (signal?.aborted) break;

            const restarted = await waitForFailedPuzzleRetryTransition({
                failureResult: completion,
                calibration: activeCal,
                dailyCal,
                boardRect: activeBoardRect,
                clickOpts,
                timing,
                signal
            });
            if (!restarted || signal?.aborted) break;

            activeCal = restarted.calibration;
            activeBoardRect = restarted.boardRect;
            await sleep(
                (timing.afterNewBoardSettleMs ?? 600) + (timing.betweenGamesDelayMs ?? 100),
                signal
            );
            currentBoardSnap = await captureScreenBuffer();
            prevFingerprint = restarted.fingerprint;
            inPuzzle = true;
            continue;
        }

        puzzleRetryCount = 0;
        completedCount++;
        remainingInDay--;
        const justFinishedDay = remainingInDay <= 0 && currentDay !== null;
        if (justFinishedDay) {
            estimatedCompletedDays++;
        }

        logFooter(
            `END PUZZLE #${completedCount} | ${dayLabel} | ${adapter.label} | ` +
            `action: ${completion.action}` +
            (completion.repairsDone > 0 ? ` (repaired ${completion.repairsDone}x)` : "")
        );

        await sleep(timing.afterCompletionSettleMs ?? 300, signal);
        if (signal?.aborted) break;

        if (targetDays !== null && estimatedCompletedDays >= targetDays) {
            const doneBtn =
                completion.doneButton ||
                (completion.action === "done_only" ? completion.actionButton : null);

            if (doneBtn) {
                console.log(
                    `Reached ${medalName} estimate (${estimatedCompletedDays}/${targetDays} days); ` +
                    "clicking Done to verify on Calendar..."
                );
                const verifyTransition = await waitForPlayOrDoneTransition({
                    completion: { action: "done_only", actionButton: doneBtn },
                    calibration: activeCal,
                    dailyCal,
                    boardRect: activeBoardRect,
                    prevFingerprint,
                    clickOpts,
                    timing,
                    signal
                });
                if (!verifyTransition || signal?.aborted) break;
                if (verifyTransition.calibration) activeCal = verifyTransition.calibration;
                if (verifyTransition.boardRect) activeBoardRect = verifyTransition.boardRect;
                await sleep(dailyCal.timing.afterMenuReturnWaitMs ?? 700, signal);
                inPuzzle = false;
                currentDay = null;
                remainingInDay = 0;
                isEstimatedDate = false;
                upcomingIncompleteDays = [];
                expectedMode = null;
                currentBoardSnap = null;
                prevFingerprint = null;
                continue;
            }

            logBanner(
                `${medalName.toUpperCase()} TARGET REACHED ` +
                `(${estimatedCompletedDays}/${targetDays} days${isEstimatedDate ? ", est." : ""}) — ` +
                "stopping before launching another day."
            );
            console.log(
                "Check the Calendar tab to confirm green days (no Done button coordinate was returned for auto-return)."
            );
            break;
        }

        logSubHeader("Transition to Next Screen");
        let afterPlay;
        try {
            afterPlay = await waitForPlayOrDoneTransition({
                completion,
                calibration: activeCal,
                dailyCal,
                boardRect: activeBoardRect,
                prevFingerprint,
                clickOpts,
                timing,
                signal
            });
        } catch (err) {
            if (signal?.aborted) break;
            if (completion.action === "play_next") {
                const fallbackSnap = await captureScreenBuffer();
                const recovered = await resolveCalibrationAndBoard(
                    fallbackSnap,
                    activeCal,
                    activeBoardRect,
                    "Play transition",
                    { required: false }
                );
                if (recovered.found) {
                    activeCal = recovered.calibration;
                    activeBoardRect = recovered.boardRect;
                    afterPlay = {
                        next: "board",
                        screenBuffer: fallbackSnap,
                        fingerprint: await computeBoardFingerprint(fallbackSnap, activeBoardRect),
                        calibration: activeCal,
                        boardRect: activeBoardRect
                    };
                } else {
                    throw new Error(
                        `${err.message} (Auto-detect also found no board — run \`node calibrate.js\` if layout changed.)`
                    );
                }
            } else {
                throw err;
            }
        }

        if (!afterPlay || signal?.aborted) break;
        if (afterPlay.calibration) activeCal = afterPlay.calibration;
        if (afterPlay.boardRect) activeBoardRect = afterPlay.boardRect;

        if (completion.action === "play_next" && afterPlay.next === "board") {
            await sleep(
                (timing.afterNewBoardSettleMs ?? 600) + (timing.betweenGamesDelayMs ?? 100),
                signal
            );
            inPuzzle = true;
            if (remainingInDay <= 0) {
                if (upcomingIncompleteDays.length > 0) {
                    currentDay = upcomingIncompleteDays.shift();
                    remainingInDay = 3;
                    isEstimatedDate = true;
                } else {
                    currentDay = null;
                    remainingInDay = 0;
                    isEstimatedDate = false;
                }
            }
            expectedMode = null;
            currentBoardSnap = await captureScreenBuffer();
            prevFingerprint = afterPlay.fingerprint;
        } else {
            if (completion.action === "play_next") {
                console.log("Returned to Daily Challenge menu; checking Calendar for remaining days...");
            }
            await sleep(dailyCal.timing.afterMenuReturnWaitMs ?? 700, signal);
            inPuzzle = false;
            currentDay = null;
            remainingInDay = 0;
            isEstimatedDate = false;
            upcomingIncompleteDays = [];
            expectedMode = null;
            currentBoardSnap = null;
            prevFingerprint = null;
        }
    }

    logBanner(
        `SESSION ENDED | ${completedCount} puzzle(s) completed | ` +
        `Total runtime: ${formatDuration(getElapsedMs())}`
    );
}

const MODES = {
    "": {
        label: "Complete entire month up to today (Day 1 -> today, via Play button)",
        targetDays: null,
        medalName: null,
        run: runFullMonthMode
    },
    g: {
        label: `Gold medal (${MEDAL_DAY_TARGETS.g.days} total green days in month)`,
        targetDays: MEDAL_DAY_TARGETS.g.days,
        medalName: MEDAL_DAY_TARGETS.g.name,
        run: runFullMonthMode
    },
    s: {
        label: `Silver medal (${MEDAL_DAY_TARGETS.s.days} total green days in month)`,
        targetDays: MEDAL_DAY_TARGETS.s.days,
        medalName: MEDAL_DAY_TARGETS.s.name,
        run: runFullMonthMode
    },
    b: {
        label: `Bronze medal (${MEDAL_DAY_TARGETS.b.days} total green days in month)`,
        targetDays: MEDAL_DAY_TARGETS.b.days,
        medalName: MEDAL_DAY_TARGETS.b.name,
        run: runFullMonthMode
    }
};

function promptMode() {
    return new Promise(resolve => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout
        });

        console.log("=== Microsoft Sudoku Daily Challenge Automation ===");
        for (const [key, cfg] of Object.entries(MODES)) {
            const label = key === "" ? "Enter" : key.toUpperCase();
            console.log(`  [${label}] ${cfg.label}`);
        }

        rl.question("\nSelect mode [Enter / G / S / B]: ", answer => {
            rl.close();
            resolve(String(answer || "").trim().toLowerCase());
        });
    });
}

async function main() {
    const modeKey = await promptMode();
    const selected = MODES[modeKey];
    if (!selected) {
        console.error(`Unknown mode "${modeKey}". Supported: Enter, G, S, B`);
        process.exitCode = 1;
        return;
    }

    const calibration = loadCalibration({ required: true });
    const dailyCal = loadDailyCalibration({ required: true });
    const timing = calibration?.timing || DEFAULT_TIMING;
    const boardRect = resolveBoardRect(calibration);

    const logSession = startLogSession({
        fileName: "daily-challenge.log",
        logToFile: true
    });

    let watcher = null;
    try {
        watcher = createExitWatcher("Escape");
        await selected.run({
            calibration,
            dailyCal,
            timing,
            boardRect,
            signal: watcher.signal,
            logSession,
            targetDays: selected.targetDays ?? null,
            medalName: selected.medalName ?? null
        });
    } catch (err) {
        console.error("Daily Challenge run failed:", err.message);
        logSession.recordErrorToFile(err);
        process.exitCode = 1;
    } finally {
        watcher?.stop();
        if (logSession.filePath) {
            console.log(`Saved daily challenge log to: ${logSession.filePath}`);
        }
        logSession.close();
    }
}

main().catch(err => {
    console.error("Daily Challenge run failed:", err.message);
    process.exitCode = 1;
});