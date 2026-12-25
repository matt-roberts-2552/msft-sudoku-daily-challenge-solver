const fs = require("fs");
const readline = require("readline");
const path = require("path");
const {
    captureScreenBuffer,
    saveDebugScreenshot,
    getImageSize,
    renderCalibrationOverlay
} = require("./lib/screen");
const {
    DAILY_CALIBRATION_FILE,
    DEBUG_DAILY_MODE_FILE,
    saveDailyCalibration,
    detectDailyMenuFrame,
    detectActiveTab,
    detectCalendarGridRect,
    detectDayPanelRects,
    getCalendarLayout,
    scanCalendarIncompleteDays,
    scanDayPanels
} = require("./lib/daily-flow");

function ask(rl, prompt) {
    return new Promise(resolve => rl.question(prompt, resolve));
}

function readExistingDailyCalibration() {
    if (!fs.existsSync(DAILY_CALIBRATION_FILE)) return null;
    try {
        return JSON.parse(fs.readFileSync(DAILY_CALIBRATION_FILE, "utf8"));
    } catch (err) {
        console.warn(
            `Warning: could not read existing ${DAILY_CALIBRATION_FILE} (${err.message}); using defaults.`
        );
        return null;
    }
}

function hasNonEmptyObject(value) {
    return Boolean(
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length > 0
    );
}

function buildUpdatedCalibration({ menu, calendarGridRect, calendarRows, panels, existing }) {
    const updated = {
        calibratedAt: new Date().toISOString(),
        menuFrameRect: menu.menuFrameRect,
        selectedDayTab: menu.selectedDayTab,
        calendarTab: menu.calendarTab,
        calendarGridRect,
        calendarGridRows: calendarRows,
        panels
    };

    if (existing?.focusClickPoint) {
        updated.focusClickPoint = existing.focusClickPoint;
    }

    if (hasNonEmptyObject(existing?.modeThresholds)) {
        updated.modeThresholds = existing.modeThresholds;
    }

    if (hasNonEmptyObject(existing?.timing)) {
        updated.timing = existing.timing;
    }

    return updated;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function captureAfterDelay(delayMs, label) {
    const secs = (delayMs / 1000).toFixed(1);
    console.log(`Switch back to Microsoft Sudoku (${label}) — capturing in ${secs}s...`);
    await sleep(delayMs);
    return captureScreenBuffer();
}

async function main() {
    const CAPTURE_DELAY_MS = 3000;
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    try {
        console.log("=== Daily Challenge Calibration ===");
        await ask(
            rl,
            "1) Open Microsoft Sudoku -> Daily Challenges -> CALENDAR tab, press Enter, then tab back: "
        );

        const calScreen = await captureAfterDelay(CAPTURE_DELAY_MS, "Calendar tab");
        const { width, height } = await getImageSize(calScreen);
        const menu = await detectDailyMenuFrame(calScreen);
        if (!menu) {
            await saveDebugScreenshot(calScreen, DEBUG_DAILY_MODE_FILE);
            throw new Error(
                "Could not detect the Daily Challenge yellow-orange frame on the Calendar tab " +
                `(saved ${DEBUG_DAILY_MODE_FILE}).`
            );
        }

        const activeTab = await detectActiveTab(calScreen, menu);
        if (activeTab !== "calendar") {
            console.warn(`Warning: detected active tab as "${activeTab}" (expected "calendar").`);
        }

        const calendarGridRect = await detectCalendarGridRect(calScreen, menu.menuFrameRect);
        if (!calendarGridRect) {
            await saveDebugScreenshot(calScreen, DEBUG_DAILY_MODE_FILE);
            throw new Error(
                "Could not detect the calendar grid inside the yellow frame " +
                `(saved ${DEBUG_DAILY_MODE_FILE}).`
            );
        }

        const layout = getCalendarLayout(new Date());
        const calScan = await scanCalendarIncompleteDays(
            calScreen,
            calendarGridRect,
            layout,
            layout.rows
        );
        console.log(
            `Detected ${layout.monthName} ${layout.year} (${layout.rows} rows, today=${layout.todayDay}): ` +
            `${calScan.completedDays.length} green, ${calScan.incompleteDays.length} incomplete ` +
            `[${calScan.incompleteDays.join(", ")}].`
        );

        const calOverlayFile = path.join(__dirname, "daily-cal-calendar.png");
        await renderCalibrationOverlay(
            calScreen,
            { left: 0, top: 0, width, height },
            [
                { rect: menu.menuFrameRect, color: "#ffff00" },
                { rect: menu.selectedDayTab, color: "#00ffff" },
                { rect: menu.calendarTab, color: "#00ff00" },
                { rect: calendarGridRect, color: "#ff00ff" },
                ...calScan.incompleteDays.map(day => ({
                    rect: calScan.days.find(d => d.day === day).rect,
                    color: "#ff3333"
                }))
            ],
            calOverlayFile
        );
        console.log(`Saved Calendar overlay: ${calOverlayFile}`);

        await ask(
            rl,
            "\n2) Click the SELECTED DATE tab (showing Classic / Irregular / Ice Breaker), press Enter, then tab back: "
        );

        const dayScreen = await captureAfterDelay(CAPTURE_DELAY_MS, "Selected Date tab");
        const dayMenu = await detectDailyMenuFrame(dayScreen);
        if (dayMenu) {
            const dx = Math.abs(dayMenu.menuFrameRect.left - menu.menuFrameRect.left);
            const dy = Math.abs(dayMenu.menuFrameRect.top - menu.menuFrameRect.top);
            const dw = Math.abs(dayMenu.menuFrameRect.width - menu.menuFrameRect.width);
            const dh = Math.abs(dayMenu.menuFrameRect.height - menu.menuFrameRect.height);
            if (dx > 4 || dy > 4 || dw > 20 || dh > 20) {
                console.warn(
                    `Warning: Daily Challenge frame shifted between Calendar and Selected Date captures ` +
                    `(dx=${dx}, dy=${dy}, dw=${dw}, dh=${dh}).`
                );
            }

            const dayTabState = await detectActiveTab(dayScreen, dayMenu);
            if (dayTabState !== "selected_day") {
                console.warn(
                    `Warning: detected active tab as "${dayTabState}" (expected "selected_day").`
                );
            }
        }

        const effectiveDayMenu = dayMenu || menu;
        const panels = await detectDayPanelRects(dayScreen, effectiveDayMenu.menuFrameRect);
        if (!panels) {
            await saveDebugScreenshot(dayScreen, DEBUG_DAILY_MODE_FILE);
            throw new Error(
                "Could not detect the 3 challenge panels (Classic, Irregular, Ice Breaker) " +
                `(saved ${DEBUG_DAILY_MODE_FILE}).`
            );
        }

        const panelStates = await scanDayPanels(dayScreen, panels);
        for (const p of panelStates) {
            console.log(
                `  Panel ${p.mode.padEnd(9)}: ${p.completed ? "COMPLETED" : "INCOMPLETE"} ` +
                `(upperWhite=${(p.upperWhite * 100).toFixed(1)}%, ` +
                `lowerWhite=${(p.lowerWhite * 100).toFixed(1)}%, ` +
                `centerWhite=${(p.centerWhite * 100).toFixed(1)}%)`
            );
        }

        const dayOverlayFile = path.join(__dirname, "daily-cal-day.png");
        await renderCalibrationOverlay(
            dayScreen,
            { left: 0, top: 0, width, height },
            [
                { rect: effectiveDayMenu.menuFrameRect, color: "#ffff00" },
                { rect: effectiveDayMenu.selectedDayTab, color: "#00ff00" },
                { rect: effectiveDayMenu.calendarTab, color: "#00ffff" },
                { rect: panels.classic, color: "#3399ff" },
                { rect: panels.irregular, color: "#cc66ff" },
                { rect: panels.ice, color: "#00cccc" }
            ],
            dayOverlayFile
        );
        console.log(`Saved Selected Date overlay: ${dayOverlayFile}`);

        const existing = readExistingDailyCalibration();
        saveDailyCalibration(
            buildUpdatedCalibration({
                menu,
                calendarGridRect,
                calendarRows: layout.rows,
                panels,
                existing
            })
        );

        console.log(`\nSaved ${DAILY_CALIBRATION_FILE}`);
        console.log("Inspect daily-cal-calendar.png and daily-cal-day.png to confirm boxes align.");
    } finally {
        rl.close();
    }
}

main().catch(err => {
    console.error("Calibration failed:", err.message);
    process.exit(1);
});