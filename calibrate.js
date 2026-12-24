const fs = require("fs");
const path = require("path");
const readline = require("readline");
const robot = require("robotjs");
const sharp = require("sharp");
const { BOARD } = require("./config");
const { CALIBRATION_DIR, CALIBRATION_FILE } = require("./lib/paths");
const {
    DEFAULT_WINDOW_TITLE,
    DEFAULT_TIMING,
    captureScreenBuffer,
    getImageSize,
    clampRect,
    isGameWindowOpen,
    isBoardVisible,
    findCompletionElementsInScreen,
    saveCalibration,
    renderCalibrationOverlay
} = require("./lib/screen");
const { sleep, clickScreenPoint } = require("./lib/input");

function createPrompter() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    return {
        ask: q =>
            new Promise(resolve => {
                rl.question(q, ans => resolve(ans.trim()));
            }),
        close: () => rl.close()
    };
}

async function saveCrop(screenBuffer, rect, filename) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const safe = clampRect(rect, imgW, imgH);
    const out = path.join(CALIBRATION_DIR, filename);

    await sharp(screenBuffer)
        .extract(safe)
        .png()
        .toFile(out);

    console.log(`Saved ${out} (${safe.left}, ${safe.top}, ${safe.width}x${safe.height})`);
    return safe;
}

async function promptBoxByMouse(ask, label) {
    await ask(`Hover mouse over the TOP-LEFT corner of ${label}, then press Enter: `);
    const p1 = robot.getMousePos();
    await ask(`Hover mouse over the BOTTOM-RIGHT corner of ${label}, then press Enter: `);
    const p2 = robot.getMousePos();

    const left = Math.min(p1.x, p2.x);
    const top = Math.min(p1.y, p2.y);
    const width = Math.max(10, Math.abs(p2.x - p1.x));
    const height = Math.max(10, Math.abs(p2.y - p1.y));

    return {
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        centerX: Math.round(left + width / 2),
        centerY: Math.round(top + height / 2)
    };
}

function hasNonEmptyObject(value) {
    return Boolean(
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length > 0
    );
}

function readExistingCalibration() {
    if (!fs.existsSync(CALIBRATION_FILE)) return null;
    try {
        return JSON.parse(fs.readFileSync(CALIBRATION_FILE, "utf8"));
    } catch (err) {
        console.warn(
            `Warning: could not read existing ${CALIBRATION_FILE} (${err.message}); using defaults.`
        );
        return null;
    }
}

async function promptTimingOverride(ask, label, key, timingOverrides) {
    const hasOverride = Object.prototype.hasOwnProperty.call(timingOverrides, key);
    const current = hasOverride ? timingOverrides[key] : DEFAULT_TIMING[key];
    const sourceTag = hasOverride ? "override" : "default";

    const ans = await ask(`  ${label} [${current} ms, ${sourceTag}]: `);
    if (ans === "") return;

    if (ans.toLowerCase() === "default") {
        delete timingOverrides[key];
        console.log(`  Reset "${key}" to defaults.json (${DEFAULT_TIMING[key]} ms).`);
        return;
    }

    const val = Number(ans);
    if (!Number.isFinite(val) || val < 0) {
        console.log(`  Invalid value "${ans}", keeping ${current} ms.`);
        return;
    }

    const rounded = Math.round(val);
    if (rounded === DEFAULT_TIMING[key]) {
        delete timingOverrides[key];
    } else {
        timingOverrides[key] = rounded;
    }
}

function buildFarmingCalibration({
    windowTitle,
    windowCheckEnabled,
    windowRect,
    detected,
    existing,
    timingOverrides
}) {
    const data = {
        calibratedAt: new Date().toISOString(),
        windowTitle,
        windowCheckEnabled,
        windowRect,
        boardRect: { ...BOARD },
        banner: detected.banner,
        done: detected.done || null,
        playAgain: detected.playAgain,
        baselines: {
            bannerFillRatio: detected.banner.fillRatio || 0.7,
            doneFillRatio: detected.done?.fillRatio || 0.6,
            playAgainFillRatio: detected.playAgain.fillRatio || 0.6
        }
    };

    if (existing?.animationSkipPoint) {
        data.animationSkipPoint = existing.animationSkipPoint;
    }

    if (hasNonEmptyObject(timingOverrides)) {
        data.timing = timingOverrides;
    }

    return data;
}

async function main() {
    fs.mkdirSync(CALIBRATION_DIR, { recursive: true });
    const { ask, close } = createPrompter();

    try {
        const existing = readExistingCalibration();
        console.log("=== Microsoft Sudoku Farming Calibration ===\n");

        // 1. Verify OS window check and active board crop
        await ask("Step 1: Open an active Sudoku board in Microsoft Sudoku, then press Enter: ");
        const boardScreen = await captureScreenBuffer();
        const { width: imgW, height: imgH } = await getImageSize(boardScreen);

        const windowTitle = existing?.windowTitle || DEFAULT_WINDOW_TITLE;
        const winStatus = await isGameWindowOpen(windowTitle);
        let windowCheckEnabled = true;

        if (winStatus.open) {
            console.log(`Window check OK ("${windowTitle}" detected).`);
        } else {
            console.log(`Window check could not find "${windowTitle}".`);
            const disable = (
                await ask("Disable OS title check and rely on visual detection only? [Y/n]: ")
            ).toLowerCase();
            windowCheckEnabled = disable === "n" || disable === "no";
        }

        const boardCheck = await isBoardVisible(boardScreen, BOARD);
        console.log(
            `Board line check: visible=${boardCheck.visible} ` +
            `(${boardCheck.verticalLines}V/${boardCheck.horizontalLines}H lines, ` +
            `contrast=${boardCheck.contrast})`
        );
        await saveCrop(boardScreen, BOARD, "calibrate-board.png");

        // Search box covering the whole game window around BOARD
        const defaultWindowRect = clampRect(
            {
                left: BOARD.left - 120,
                top: BOARD.top - 300,
                width: BOARD.width + 240,
                height: BOARD.height + 520
            },
            imgW,
            imgH
        );

        const customWin = (
            await ask(
                "Use auto search region around BOARD for the game window? [Y/n]: "
            )
        ).toLowerCase();

        const windowRect =
            customWin === "n" || customWin === "no"
                ? await promptBoxByMouse(ask, "the Microsoft Sudoku window")
                : defaultWindowRect;

        await saveCrop(boardScreen, windowRect, "calibrate-window-board.png");

        // 2. Capture completion screen & detect button + banner
        await ask(
            "\nStep 2: Finish a puzzle so the Congratulations / Done / Play Again " +
            "screen is visible, then press Enter: "
        );
        const compScreen = await captureScreenBuffer();
        await saveCrop(compScreen, windowRect, "calibrate-window-completion.png");

        let detected = await findCompletionElementsInScreen(compScreen, windowRect);

        if (detected) {
            console.log("\nAuto-detected completion screen elements:");
            console.log("  Banner (blue):     ", detected.banner);
            console.log("  Done (cyan):       ", detected.done || "not found (optional)");
            console.log("  Play Again (orange):", detected.playAgain);
        } else {
            console.log("\nCould not auto-detect all completion screen elements.");
            const useManual = (
                await ask("Capture Banner and Play Again manually with mouse hover? [Y/n]: ")
            ).toLowerCase();

            if (useManual === "n" || useManual === "no") {
                throw new Error("Calibration cancelled — completion elements not detected.");
            }

            const banner = await promptBoxByMouse(ask, 'the blue "Congratulations!" banner');
            const done = await promptBoxByMouse(ask, 'the blue "Done" button');
            const playAgain = await promptBoxByMouse(ask, 'the orange "Play Again" button');
            detected = { banner, done, playAgain };
        }

        await saveCrop(compScreen, detected.banner, "calibrate-banner.png");
        if (detected.done) {
            await saveCrop(compScreen, detected.done, "calibrate-done.png");
        }
        await saveCrop(compScreen, detected.playAgain, "calibrate-play-again.png");

        const overlayPath = path.join(CALIBRATION_DIR, "calibrate-overlay.png");
        await renderCalibrationOverlay(
            compScreen,
            windowRect,
            [
                { rect: detected.banner, color: "#0088ff" },
                { rect: detected.done, color: "#00ffff" },
                { rect: detected.playAgain, color: "#ff8800" }
            ],
            overlayPath
        );
        console.log(
            `\nSaved visual overlay: ${overlayPath}\n` +
            "  (blue = Congratulations banner, cyan = Done, orange = Play Again)"
        );

        const looksRight = (
            await ask("Open the cropped images to check. Do the boxes look correct? [Y/n]: ")
        ).toLowerCase();

        if (looksRight === "n" || looksRight === "no") {
            const banner = await promptBoxByMouse(ask, 'the blue "Congratulations!" banner');
            const done = await promptBoxByMouse(ask, 'the blue "Done" button');
            const playAgain = await promptBoxByMouse(ask, 'the orange "Play Again" button');
            detected = { banner, done, playAgain };

            await saveCrop(compScreen, detected.banner, "calibrate-banner.png");
            await saveCrop(compScreen, detected.done, "calibrate-done.png");
            await saveCrop(compScreen, detected.playAgain, "calibrate-play-again.png");
        }

        // 3. Optionally measure transition timing by test-clicking Play Again
        const timingOverrides = hasNonEmptyObject(existing?.timing)
            ? { ...existing.timing }
            : {};

        const runTimingTest = (
            await ask(
                "\nStep 3: Click Play Again now to measure new-board load timing? [Y/n]: "
            )
        ).toLowerCase();

        if (runTimingTest !== "n" && runTimingTest !== "no") {
            console.log(
                `Clicking Play Again at (${detected.playAgain.centerX}, ${detected.playAgain.centerY})...`
            );
            const t0 = Date.now();
            await clickScreenPoint(
                detected.playAgain.centerX,
                detected.playAgain.centerY
            );

            let streak = 0;
            let loadedScreen = null;
            let elapsed = 0;

            while (Date.now() - t0 <= 20000) {
                await sleep(250);
                const snap = await captureScreenBuffer();
                const check = await isBoardVisible(snap, BOARD);

                if (check.visible) {
                    streak++;
                    if (streak >= 2) {
                        elapsed = Date.now() - t0;
                        loadedScreen = snap;
                        break;
                    }
                } else {
                    streak = 0;
                }
            }

            if (loadedScreen) {
                const suggestedTimeout = Math.max(12000, elapsed * 3);
                const suggestedSettle = Math.min(
                    2500,
                    Math.max(600, Math.round(elapsed * 0.35))
                );
                console.log(
                    `New board detected in ${elapsed} ms ` +
                    `(suggested if overriding defaults: newBoardTimeoutMs=${suggestedTimeout}, ` +
                    `afterNewBoardSettleMs=${suggestedSettle}).`
                );
                await saveCrop(loadedScreen, BOARD, "calibrate-after-play-again.png");
            } else {
                console.log(
                    "Warning: did not detect the new board within 20s; leaving defaults unchanged."
                );
            }
        }

        console.log(
            "\nOptional local timing overrides (Enter keeps current; type 'default' to clear an override):"
        );
        await promptTimingOverride(
            ask,
            "Wait after Chrome closes before checking game",
            "afterBrowserCloseMs",
            timingOverrides
        );
        await promptTimingOverride(
            ask,
            "Wait after final digit before polling completion",
            "afterLastDigitWaitMs",
            timingOverrides
        );
        await promptTimingOverride(
            ask,
            "Max wait for completion screen",
            "completionTimeoutMs",
            timingOverrides
        );
        await promptTimingOverride(
            ask,
            "Settle delay before clicking Play Again",
            "afterCompletionSettleMs",
            timingOverrides
        );
        await promptTimingOverride(
            ask,
            "Max wait for new board after Play Again",
            "newBoardTimeoutMs",
            timingOverrides
        );
        await promptTimingOverride(
            ask,
            "Settle delay after new board appears before scanning",
            "afterNewBoardSettleMs",
            timingOverrides
        );
        await promptTimingOverride(
            ask,
            "Extra pause between consecutive games",
            "betweenGamesDelayMs",
            timingOverrides
        );

        const data = buildFarmingCalibration({
            windowTitle,
            windowCheckEnabled,
            windowRect,
            detected,
            existing,
            timingOverrides
        });

        saveCalibration(data);
        console.log(`\nSaved calibration to: ${CALIBRATION_FILE}`);
        if (!data.timing) {
            console.log("No local timing overrides saved; using defaults.json.");
        }
        console.log("You can now run `node classic.js` or `node irregular.js` with >1 completion.");
    } finally {
        close();
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});