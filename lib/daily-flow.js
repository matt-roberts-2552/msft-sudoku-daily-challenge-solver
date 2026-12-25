const fs = require("fs");
const path = require("path");
const { SKIP_ANIMATIONS = true } = require("../config");
const { DEBUG_UNEXPECTED_FILE } = require("./paths");
const {
    sleep,
    focusBoard,
    clickScreenPoint,
    typeDigitAtCell,
    enterSolution
} = require("./input");
const {
    DEFAULT_TIMING,
    SAME_BOARD_MAX_DIFF,
    loadCalibration,
    captureScreenBuffer,
    saveDebugScreenshot,
    getImageSize,
    clampRect,
    extractRawRegion,
    assertGameWindowOpen,
    isValidRect,
    resolveBoardRect,
    ensureActiveBoardRect,
    isBoardVisible,
    findEmptyCells,
    computeBoardFingerprint,
    boardDifference,
    classifyScreen,
    renderCalibrationOverlay,
    inspectCells
} = require("./screen");
const { DAILY_DEFAULTS } = require("./defaults");

const DAILY_CALIBRATION_FILE = path.join(__dirname, "..", "calibration-daily.json");
const DEBUG_DAILY_MODE_FILE = path.join(__dirname, "..", "debug-daily-mode.png");
const DEBUG_DAILY_REQ_FILE = path.join(__dirname, "..", "debug-daily-requirement.png");

const BASE_CALENDAR_ROWS = DAILY_DEFAULTS.baseCalendarRows;
const DEFAULT_DAILY_TIMING = DAILY_DEFAULTS.timing;
const DEFAULT_MODE_THRESHOLDS = DAILY_DEFAULTS.modeThresholds;
const DEFAULT_REPAIR_DELAYS = DAILY_DEFAULTS.repairDelays;
const LOW_DIGIT_CONF_THRESHOLD = DAILY_DEFAULTS.requirementThresholds.lowDigitConfThreshold;
const LOW_WORD_CONF_THRESHOLD = DAILY_DEFAULTS.requirementThresholds.lowWordConfThreshold;

// ---------- CALIBRATION IO ----------

function inferCalibratedCalendarRows(raw) {
    if (
        Number.isInteger(raw?.calendarGridRows) &&
        raw.calendarGridRows >= 4 &&
        raw.calendarGridRows <= 6
    ) {
        return raw.calendarGridRows;
    }

    if (raw?.calibratedAt) {
        const parsed = new Date(raw.calibratedAt);
        if (!Number.isNaN(parsed.getTime())) {
            return getCalendarLayout(parsed).rows;
        }
    }

    return BASE_CALENDAR_ROWS;
}

function loadDailyCalibration({ required = false } = {}) {
    if (!fs.existsSync(DAILY_CALIBRATION_FILE)) {
        if (required) {
            throw new Error(
                "No calibration-daily.json found. Run `node calibrate-daily.js` first."
            );
        }
        return null;
    }

    const raw = JSON.parse(fs.readFileSync(DAILY_CALIBRATION_FILE, "utf8"));
    const calibratedRows = inferCalibratedCalendarRows(raw);
    const calendarGridRect = raw.calendarGridRect
        ? resolveCalendarGridRect(raw.calendarGridRect, BASE_CALENDAR_ROWS, calibratedRows)
        : null;

    return {
        calibratedAt: raw.calibratedAt || null,
        menuFrameRect: raw.menuFrameRect || null,
        selectedDayTab: raw.selectedDayTab || null,
        calendarTab: raw.calendarTab || null,
        calendarGridRect,
        // Normalized to BASE_CALENDAR_ROWS so callers stay accurate without passing row count
        calendarGridRows: BASE_CALENDAR_ROWS,
        panels: raw.panels || null,
        focusClickPoint: raw.focusClickPoint || null,
        modeThresholds: {
            ...DEFAULT_MODE_THRESHOLDS,
            ...(raw.modeThresholds || {})
        },
        timing: {
            ...DEFAULT_DAILY_TIMING,
            ...(raw.timing || {})
        }
    };
}

function saveDailyCalibration(data) {
    fs.writeFileSync(
        DAILY_CALIBRATION_FILE,
        JSON.stringify(data, null, 2),
        "utf8"
    );
}

// ---------- COLOR & COMPONENT HELPERS ----------

function isDailyYellowFrame(r, g, b) {
    if (r < 215 || g < 158 || g > 246 || b > 165) return false;
    // Top amber-gold band of the container and active tab
    if (b <= 78 && r - b >= 145 && g <= 238) return true;
    // Lower butter-yellow gradient (keeps G close to R so peach future dates stay excluded)
    return r - b >= 95 && g - b >= 70 && r - g <= 52;
}

function isDailyInactiveTabOrange(r, g, b) {
    return (
        r >= 200 &&
        g >= 55 &&
        g <= 138 &&
        b <= 58 &&
        r - g >= 85
    );
}

function isBannerBlue(r, g, b) {
    return (
        r <= 115 &&
        g >= 25 &&
        g <= 170 &&
        b >= 110 &&
        b - r >= 65 &&
        b - g >= 20
    );
}

function isDoneBlue(r, g, b) {
    return (
        b >= 160 &&
        g >= 95 &&
        r <= 140 &&
        b - r >= 65 &&
        b >= g - 15
    );
}

function isPlayOrange(r, g, b) {
    return (
        r >= 195 &&
        g >= 75 &&
        g <= 225 &&
        b <= 95 &&
        r - b >= 105 &&
        r - g >= 18
    );
}

function medianFromHist(hist, total) {
    const target = Math.floor(total / 2);
    let acc = 0;
    for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc > target) return v;
    }
    return 0;
}

function rectCenter(rect) {
    return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2)
    };
}

function getMenuFocusPoint(dailyCal, menuFrameRect = null, calendarTab = null) {
    const override = dailyCal?.focusClickPoint;
    if (override && Number.isFinite(override.x) && Number.isFinite(override.y)) {
        return { x: Math.round(override.x), y: Math.round(override.y) };
    }

    const frame = menuFrameRect || dailyCal?.menuFrameRect;
    const calTab = calendarTab || dailyCal?.calendarTab;
    if (!frame) return null;

    const frameRight = frame.left + frame.width;

    // Empty background space to the right of the Calendar tab (non-interactive on both tabs)
    if (calTab) {
        const calTabRight = calTab.left + calTab.width;
        const openWidth = frameRight - calTabRight;
        if (openWidth >= 80) {
            return {
                x: Math.round(calTabRight + openWidth / 2),
                y: Math.round(calTab.top + calTab.height / 2)
            };
        }
    }

    // Fallback for narrow windows: blank yellow-orange top margin inside the container
    return {
        x: Math.round(frame.left + frame.width / 2),
        y: Math.round(frame.top + 10)
    };
}

function rectBottom(rect) {
    return Number.isFinite(rect.bottom) ? rect.bottom : rect.top + rect.height;
}

function findRuns(boolArr, minLen = 10) {
    const runs = [];
    let start = -1;
    for (let i = 0; i < boolArr.length; i++) {
        if (boolArr[i] && start === -1) {
            start = i;
        } else if (!boolArr[i] && start !== -1) {
            if (i - start >= minLen) runs.push({ start, end: i });
            start = -1;
        }
    }
    if (start !== -1 && boolArr.length - start >= minLen) {
        runs.push({ start, end: boolArr.length });
    }
    return runs;
}

function findComponents(data, width, height, channels, offsetLeft, offsetTop, predicate, filter) {
    const total = width * height;
    const mask = new Uint8Array(total);

    for (let i = 0; i < total; i++) {
        const o = i * channels;
        if (predicate(data[o], data[o + 1], data[o + 2])) mask[i] = 1;
    }

    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);
    const results = [];

    for (let start = 0; start < total; start++) {
        if (!mask[start] || visited[start]) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;

        let minX = width;
        let maxX = 0;
        let minY = height;
        let maxY = 0;

        while (head < tail) {
            const idx = queue[head++];
            const x = idx % width;
            const y = Math.floor(idx / width);

            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;

            if (x > 0 && mask[idx - 1] && !visited[idx - 1]) {
                visited[idx - 1] = 1;
                queue[tail++] = idx - 1;
            }
            if (x + 1 < width && mask[idx + 1] && !visited[idx + 1]) {
                visited[idx + 1] = 1;
                queue[tail++] = idx + 1;
            }
            if (y > 0 && mask[idx - width] && !visited[idx - width]) {
                visited[idx - width] = 1;
                queue[tail++] = idx - width;
            }
            if (y + 1 < height && mask[idx + width] && !visited[idx + width]) {
                visited[idx + width] = 1;
                queue[tail++] = idx + width;
            }
        }

        const boxW = maxX - minX + 1;
        const boxH = maxY - minY + 1;
        const area = tail;
        const comp = {
            left: offsetLeft + minX,
            top: offsetTop + minY,
            width: boxW,
            height: boxH,
            right: offsetLeft + maxX + 1,
            bottom: offsetTop + maxY + 1,
            centerX: Math.round(offsetLeft + (minX + maxX) / 2),
            centerY: Math.round(offsetTop + (minY + maxY) / 2),
            area,
            fillRatio: area / (boxW * boxH),
            aspect: boxW / boxH
        };

        if (!filter || filter(comp)) results.push(comp);
    }

    results.sort((a, b) => b.area - a.area);
    return results;
}

function mergeHorizontalFragments(
    components,
    { maxGapX = 60, maxCenterYDiff = 20, minVerticalOverlap = 2 } = {}
) {
    if (!components.length) return [];

    const merged = components.map(c => ({ ...c }));
    let changed = true;

    while (changed) {
        changed = false;
        for (let i = 0; i < merged.length && !changed; i++) {
            for (let j = i + 1; j < merged.length; j++) {
                const a = merged[i];
                const b = merged[j];
                const gapX = Math.max(0, b.left - a.right, a.left - b.right);
                const overlapY =
                    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                const diffCY = Math.abs(a.centerY - b.centerY);

                if (
                    gapX <= maxGapX &&
                    diffCY <= maxCenterYDiff &&
                    overlapY >= minVerticalOverlap
                ) {
                    const left = Math.min(a.left, b.left);
                    const top = Math.min(a.top, b.top);
                    const right = Math.max(a.right, b.right);
                    const bottom = Math.max(a.bottom, b.bottom);
                    const width = right - left;
                    const height = bottom - top;
                    const area = a.area + b.area;

                    merged[i] = {
                        left,
                        top,
                        width,
                        height,
                        right,
                        bottom,
                        centerX: Math.round((left + right) / 2),
                        centerY: Math.round((top + bottom) / 2),
                        area,
                        fillRatio: area / (width * height),
                        aspect: width / height
                    };
                    merged.splice(j, 1);
                    changed = true;
                    break;
                }
            }
        }
    }

    merged.sort((a, b) => b.area - a.area);
    return merged;
}

// ---------- DAILY CHALLENGE MENU DETECTION ----------

async function detectDailyMenuFrame(screenBuffer, searchRegion = null) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const region = searchRegion
        ? clampRect(searchRegion, imgW, imgH)
        : { left: 0, top: 0, width: imgW, height: imgH };

    const { data, info, rect } = await extractRawRegion(screenBuffer, region);
    const { width, height, channels } = info;

    // 1. Identify rows belonging to the wide yellow-orange container body
    const rowYellow = new Uint32Array(height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * channels;
            if (isDailyYellowFrame(data[o], data[o + 1], data[o + 2])) {
                rowYellow[y]++;
            }
        }
    }

    // Main horizontal border strip of the container spans most of its width
    const minRowWidth = Math.max(250, Math.round(width * 0.35));
    let frameTop = -1;
    let frameBottom = -1;
    let lowYellowStreak = 0;

    for (let y = 0; y < height; y++) {
        if (frameTop === -1) {
            if (rowYellow[y] >= minRowWidth) {
                frameTop = y;
                frameBottom = y;
                lowYellowStreak = 0;
            }
            continue;
        }

        // Stop at the gray gap below the yellow container so a wide yellow
        // December Progress bar fill cannot pull frameBottom downward.
        if (rowYellow[y] < 8) {
            lowYellowStreak++;
            if (lowYellowStreak >= 8) break;
        } else {
            lowYellowStreak = 0;
            if (rowYellow[y] >= minRowWidth) {
                frameBottom = y;
            }
        }
    }

    if (frameTop === -1 || frameBottom - frameTop < 220) {
        return null;
    }

    // Use columns containing yellow pixels across the body band to find frame left/right
    const bodyHeight = frameBottom - frameTop + 1;
    const minColHits = Math.max(25, Math.round(bodyHeight * 0.08));
    let frameLeft = -1;
    let frameRight = -1;

    for (let x = 0; x < width; x++) {
        let hits = 0;
        for (let y = frameTop; y <= frameBottom; y++) {
            const o = (y * width + x) * channels;
            if (isDailyYellowFrame(data[o], data[o + 1], data[o + 2])) hits++;
        }
        if (hits >= minColHits) {
            if (frameLeft === -1) frameLeft = x;
            frameRight = x;
        }
    }

    if (frameLeft === -1 || frameRight - frameLeft < 300) {
        return null;
    }

    // 2. Detect the two tabs directly above frameTop
    const tabBandBottom = Math.max(1, frameTop - 3);
    const tabBandTop = Math.max(0, frameTop - Math.round(bodyHeight * 0.11));
    const tabBandH = tabBandBottom - tabBandTop;

    const colTabHit = new Array(frameRight - frameLeft + 1).fill(false);
    for (let x = frameLeft; x <= frameRight; x++) {
        let hits = 0;
        for (let y = tabBandTop; y < tabBandBottom; y++) {
            const o = (y * width + x) * channels;
            const r = data[o];
            const g = data[o + 1];
            const b = data[o + 2];
            if (isDailyYellowFrame(r, g, b) || isDailyInactiveTabOrange(r, g, b)) {
                hits++;
            }
        }
        colTabHit[x - frameLeft] = hits >= Math.max(6, Math.round(tabBandH * 0.35));
    }

    const tabSpanRuns = findRuns(colTabHit, 80);
    if (tabSpanRuns.length === 0) {
        return null;
    }

    const tabGlobalLeft = frameLeft + tabSpanRuns[0].start;
    const tabGlobalRight = frameLeft + tabSpanRuns[tabSpanRuns.length - 1].end;
    let actualTabTop = tabBandTop;
    for (let y = tabBandTop; y < tabBandBottom; y++) {
        let hits = 0;
        for (let x = tabGlobalLeft; x < tabGlobalRight; x++) {
            const o = (y * width + x) * channels;
            if (
                isDailyYellowFrame(data[o], data[o + 1], data[o + 2]) ||
                isDailyInactiveTabOrange(data[o], data[o + 1], data[o + 2])
            ) {
                hits++;
            }
        }
        if (hits >= Math.round((tabGlobalRight - tabGlobalLeft) * 0.25)) {
            actualTabTop = y;
            break;
        }
    }

    let selectedDayTab = null;
    let calendarTab = null;

    if (tabSpanRuns.length >= 2) {
        const r0 = tabSpanRuns[0];
        const r1 = tabSpanRuns[1];
        selectedDayTab = {
            left: rect.left + frameLeft + r0.start,
            top: rect.top + actualTabTop,
            width: r0.end - r0.start,
            height: tabBandBottom - actualTabTop
        };
        calendarTab = {
            left: rect.left + frameLeft + r1.start,
            top: rect.top + actualTabTop,
            width: r1.end - r1.start,
            height: tabBandBottom - actualTabTop
        };
    } else {
        const span = tabSpanRuns[0];
        const spanLen = span.end - span.start;
        const isYellowCol = new Array(spanLen).fill(0);

        for (let i = 0; i < spanLen; i++) {
            const x = frameLeft + span.start + i;
            let yVotes = 0;
            let oVotes = 0;
            for (let y = actualTabTop; y < tabBandBottom; y++) {
                const o = (y * width + x) * channels;
                const r = data[o];
                const g = data[o + 1];
                const b = data[o + 2];
                if (isDailyYellowFrame(r, g, b)) yVotes++;
                else if (isDailyInactiveTabOrange(r, g, b)) oVotes++;
            }
            if (yVotes > oVotes) isYellowCol[i] = 1;
            else if (oVotes > yVotes) isYellowCol[i] = -1;
        }

        let bestSeam = Math.round(spanLen * 0.51);
        let bestDiff = -1;
        for (let i = Math.round(spanLen * 0.35); i <= Math.round(spanLen * 0.65); i++) {
            let leftSum = 0;
            let rightSum = 0;
            for (let j = Math.max(0, i - 16); j < i; j++) leftSum += isYellowCol[j];
            for (let j = i; j < Math.min(spanLen, i + 16); j++) rightSum += isYellowCol[j];
            const diff = Math.abs(leftSum - rightSum);
            if (diff > bestDiff) {
                bestDiff = diff;
                bestSeam = i;
            }
        }

        const seamX = frameLeft + span.start + bestSeam;
        const tabHeight = Math.max(20, tabBandBottom - actualTabTop);

        selectedDayTab = {
            left: rect.left + frameLeft + span.start,
            top: rect.top + actualTabTop,
            width: bestSeam,
            height: tabHeight
        };
        calendarTab = {
            left: rect.left + seamX,
            top: rect.top + actualTabTop,
            width: span.end - span.start - bestSeam,
            height: tabHeight
        };
    }

    const menuFrameRect = {
        left: rect.left + frameLeft,
        top: rect.top + frameTop,
        width: frameRight - frameLeft + 1,
        height: frameBottom - frameTop + 1
    };

    return {
        menuFrameRect,
        selectedDayTab,
        calendarTab
    };
}

async function detectActiveTab(screenBuffer, dailyCal) {
    const dayTab = dailyCal.selectedDayTab;
    const calTab = dailyCal.calendarTab;
    if (!dayTab || !calTab) return "unknown";

    async function tabYellowFraction(tabRect) {
        const { data, info } = await extractRawRegion(screenBuffer, tabRect);
        let yellow = 0;
        let orange = 0;
        const total = info.width * info.height;
        for (let i = 0; i < total; i++) {
            const o = i * info.channels;
            const r = data[o];
            const g = data[o + 1];
            const b = data[o + 2];
            if (isDailyYellowFrame(r, g, b)) yellow++;
            else if (isDailyInactiveTabOrange(r, g, b)) orange++;
        }
        return {
            yellowRatio: total > 0 ? yellow / total : 0,
            orangeRatio: total > 0 ? orange / total : 0
        };
    }

    const dayScore = await tabYellowFraction(dayTab);
    const calScore = await tabYellowFraction(calTab);

    if (dayScore.yellowRatio >= 0.35 && calScore.orangeRatio >= 0.35) {
        return "selected_day";
    }
    if (calScore.yellowRatio >= 0.35 && dayScore.orangeRatio >= 0.35) {
        return "calendar";
    }
    if (dayScore.yellowRatio > calScore.yellowRatio + 0.15) return "selected_day";
    if (calScore.yellowRatio > dayScore.yellowRatio + 0.15) return "calendar";
    return "unknown";
}

async function detectCalendarGridRect(screenBuffer, menuFrameRect) {
    const { data, info, rect } = await extractRawRegion(screenBuffer, menuFrameRect);
    const { width, height, channels } = info;

    // Calendar cells are non-yellow blocks below the yellow Sun..Sat header strip
    const rowNonYellow = new Uint32Array(height);
    for (let y = 0; y < height; y++) {
        let count = 0;
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * channels;
            if (!isDailyYellowFrame(data[o], data[o + 1], data[o + 2])) count++;
        }
        rowNonYellow[y] = count;
    }

    const minRowHits = Math.round(width * 0.55);
    let top = -1;
    let bottom = -1;
    for (let y = 0; y < height; y++) {
        if (rowNonYellow[y] >= minRowHits) {
            if (top === -1) top = y;
            bottom = y;
        }
    }
    if (top === -1 || bottom - top < 120) return null;

    const minColHits = Math.round((bottom - top + 1) * 0.55);
    let left = -1;
    let right = -1;
    for (let x = 0; x < width; x++) {
        let count = 0;
        for (let y = top; y <= bottom; y++) {
            const o = (y * width + x) * channels;
            if (!isDailyYellowFrame(data[o], data[o + 1], data[o + 2])) count++;
        }
        if (count >= minColHits) {
            if (left === -1) left = x;
            right = x;
        }
    }
    if (left === -1 || right - left < 200) return null;

    return {
        left: rect.left + left,
        top: rect.top + top,
        width: right - left + 1,
        height: bottom - top + 1
    };
}

async function detectDayPanelRects(screenBuffer, menuFrameRect) {
    const { data, info, rect } = await extractRawRegion(screenBuffer, menuFrameRect);
    const { width, height, channels } = info;

    // 3 tall colored cards (Classic blue, Irregular purple, Ice Breaker teal) separated by yellow gutters
    const colNonYellow = new Uint32Array(width);
    for (let x = 0; x < width; x++) {
        let count = 0;
        for (let y = 0; y < height; y++) {
            const o = (y * width + x) * channels;
            if (!isDailyYellowFrame(data[o], data[o + 1], data[o + 2])) count++;
        }
        colNonYellow[x] = count;
    }

    const colFlags = Array.from(
        colNonYellow,
        hits => hits >= Math.round(height * 0.35)
    );
    const runs = findRuns(colFlags, Math.round(width * 0.16));
    if (runs.length < 3) return null;

    // Take the 3 widest runs sorted left -> right
    const topThree = [...runs]
        .sort((a, b) => (b.end - b.start) - (a.end - a.start))
        .slice(0, 3)
        .sort((a, b) => a.start - b.start);

    const modes = ["classic", "irregular", "ice"];
    const panels = {};

    for (let p = 0; p < 3; p++) {
        const span = topThree[p];
        const minRowHits = Math.round((span.end - span.start) * 0.6);
        let top = -1;
        let bottom = -1;

        for (let y = 0; y < height; y++) {
            let hits = 0;
            for (let x = span.start; x < span.end; x++) {
                const o = (y * width + x) * channels;
                if (!isDailyYellowFrame(data[o], data[o + 1], data[o + 2])) hits++;
            }
            if (hits >= minRowHits) {
                if (top === -1) top = y;
                bottom = y;
            }
        }

        if (top === -1 || bottom - top < 100) return null;

        panels[modes[p]] = {
            left: rect.left + span.start,
            top: rect.top + top,
            width: span.end - span.start,
            height: bottom - top + 1
        };
    }

    return panels;
}

// ---------- CALENDAR SCANNING ----------

function getCalendarLayout(date = new Date()) {
    const year = date.getFullYear();
    const month = date.getMonth(); // 0-indexed
    const todayDay = date.getDate();
    const firstWeekday = new Date(year, month, 1).getDay(); // 0=Sun..6=Sat
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const rows = Math.ceil((firstWeekday + daysInMonth) / 7);
    const monthName = date.toLocaleString("en-US", { month: "long" });

    return { year, month, monthName, todayDay, firstWeekday, daysInMonth, rows };
}

function resolveCalendarGridRect(gridRect, targetRows, baseRows = BASE_CALENDAR_ROWS) {
    if (!gridRect || targetRows === baseRows) return gridRect;

    const rowHeight = gridRect.height / baseRows;
    const centerY = gridRect.top + gridRect.height / 2;
    const height = Math.round(rowHeight * targetRows);
    const top = Math.round(centerY - height / 2);

    return {
        left: gridRect.left,
        top,
        width: gridRect.width,
        height
    };
}

function getCalendarDayRect(
    gridRect,
    layout,
    dayNumber,
    baseRows = BASE_CALENDAR_ROWS
) {
    const effectiveRect = resolveCalendarGridRect(gridRect, layout.rows, baseRows);
    const slot = layout.firstWeekday + (dayNumber - 1);
    const row = Math.floor(slot / 7);
    const col = slot % 7;
    const cellW = effectiveRect.width / 7;
    const cellH = effectiveRect.height / layout.rows;

    return {
        row,
        col,
        left: Math.round(effectiveRect.left + col * cellW),
        top: Math.round(effectiveRect.top + row * cellH),
        width: Math.round(cellW),
        height: Math.round(cellH)
    };
}

async function scanCalendarIncompleteDays(
    screenBuffer,
    gridRect,
    layout,
    baseRows = BASE_CALENDAR_ROWS
) {
    const effectiveRect = resolveCalendarGridRect(gridRect, layout.rows, baseRows);
    const { data, info } = await extractRawRegion(screenBuffer, effectiveRect);
    const { width, height, channels } = info;
    const cellW = width / 7;
    const cellH = height / layout.rows;

    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);

    const days = [];
    const incompleteDays = [];
    const completedDays = [];

    const maxDay = Math.min(layout.todayDay, layout.daysInMonth);

    for (let day = 1; day <= maxDay; day++) {
        const slot = layout.firstWeekday + (day - 1);
        const row = Math.floor(slot / 7);
        const col = slot % 7;

        // Inner center box avoids white selection outline, day number, and "2/3" label
        const xStart = Math.max(0, Math.floor(col * cellW + cellW * 0.22));
        const xEnd = Math.min(width, Math.ceil((col + 1) * cellW - cellW * 0.22));
        const yStart = Math.max(0, Math.floor(row * cellH + cellH * 0.22));
        const yEnd = Math.min(height, Math.ceil((row + 1) * cellH - cellH * 0.30));

        histR.fill(0);
        histG.fill(0);
        histB.fill(0);

        let total = 0;
        for (let y = yStart; y < yEnd; y++) {
            for (let x = xStart; x < xEnd; x++) {
                const o = (y * width + x) * channels;
                histR[data[o]]++;
                histG[data[o + 1]]++;
                histB[data[o + 2]]++;
                total++;
            }
        }

        const r = medianFromHist(histR, total);
        const g = medianFromHist(histG, total);
        const b = medianFromHist(histB, total);

        let status = "unknown";
        if (g > r + 40 && g > b + 40) {
            status = "completed";
            completedDays.push(day);
        } else if (r >= 185 && g <= 170 && r - g >= 50) {
            // Covers both orange-red (0/3..2/3) and lighter coral selected day
            status = "incomplete";
            incompleteDays.push(day);
        } else {
            // Safe fallback for any day <= today that isn't green
            status = "unknown";
            incompleteDays.push(day);
        }

        days.push({
            day,
            status,
            medRGB: `${r},${g},${b}`,
            rect: getCalendarDayRect(effectiveRect, layout, day, layout.rows)
        });
    }

    return { days, incompleteDays, completedDays };
}

// ---------- SELECTED DAY PANEL SCANNING ----------

function whitePixelFraction(data, width, height, channels, x0, y0, x1, y1) {
    let total = 0;
    let white = 0;
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const o = (y * width + x) * channels;
            if (data[o] >= 205 && data[o + 1] >= 205 && data[o + 2] >= 205) {
                white++;
            }
            total++;
        }
    }
    return total > 0 ? white / total : 0;
}

async function scanDayPanels(screenBuffer, panels) {
    const order = ["classic", "irregular", "ice"];
    const results = [];

    for (const mode of order) {
        const panelRect = panels?.[mode];
        if (!panelRect) continue;

        const { data, info } = await extractRawRegion(screenBuffer, panelRect);
        const { width, height, channels } = info;

        // On completed panels, the giant white scalloped ribbon occupies BOTH:
        //   - upper band (y = 0.18..0.30): top of ribbon (below any XP text)
        //   - lower band (y = 0.63..0.78): ribbon tails (below mode tile icons)
        const x0 = Math.floor(width * 0.25);
        const x1 = Math.ceil(width * 0.75);
        const upperWhite = whitePixelFraction(
            data, width, height, channels,
            x0, Math.floor(height * 0.18), x1, Math.ceil(height * 0.30)
        );
        const lowerWhite = whitePixelFraction(
            data, width, height, channels,
            x0, Math.floor(height * 0.63), x1, Math.ceil(height * 0.78)
        );
        const centerWhite = whitePixelFraction(
            data, width, height, channels,
            Math.floor(width * 0.20), Math.floor(height * 0.24),
            Math.ceil(width * 0.80), Math.ceil(height * 0.68)
        );

        const completed =
            (upperWhite >= 0.08 && lowerWhite >= 0.10) ||
            centerWhite >= 0.35;

        results.push({
            mode,
            rect: panelRect,
            completed,
            upperWhite,
            lowerWhite,
            centerWhite
        });
    }

    return results;
}

// ---------- ACTIVE BOARD MODE DETECTION (CLASSIC / IRREGULAR / ICE) ----------

function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    const idx = Math.min(
        sorted.length - 1,
        Math.max(0, Math.floor((sorted.length - 1) * p))
    );
    return sorted[idx];
}

function rgbToHslLocal(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const delta = max - min;

    let h = 0;
    let s = 0;
    const l = (max + min) / 2;

    if (delta !== 0) {
        s = delta / (1 - Math.abs(2 * l - 1));
        switch (max) {
            case rn:
                h = 60 * (((gn - bn) / delta) % 6);
                break;
            case gn:
                h = 60 * ((bn - rn) / delta + 2);
                break;
            default:
                h = 60 * ((rn - gn) / delta + 4);
                break;
        }
    }
    if (h < 0) h += 360;
    return { h, s, l };
}

// Matches ice.js's isIceColor() so tinted Irregular regions and selection highlights are rejected.
function isStrictIcePixel(r, g, b) {
    const { h, s } = rgbToHslLocal(r, g, b);
    return (
        h >= 175 &&
        h <= 225 &&
        s >= 0.18 &&
        b >= 130 &&
        b - r >= 18 &&
        b >= g * 0.90
    );
}

async function detectActiveBoardMode(screenBuffer, boardRect = null, thresholds = DEFAULT_MODE_THRESHOLDS) {
    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect();
    const t = { ...DEFAULT_MODE_THRESHOLDS, ...thresholds };
    const { data, info } = await extractRawRegion(screenBuffer, activeBoard);
    const { width, height, channels } = info;
    const cellW = width / 9;
    const cellH = height / 9;

    // Step 1: Analyze 3x3 vs. non-3x3 border lines first.
    // Real Ice Breaker boards always use a Classic 3x3 grid, so Irregular boards exit early here.
    const grey = new Uint8Array(width * height);
    for (let i = 0; i < width * height; i++) {
        const o = i * channels;
        grey[i] = Math.round(data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114);
    }

    const boxScores = [];
    const nonBoxScores = [];
    const sampleOffsets = [-4, -3, -2, -1, 0, 1, 2, 3, 4];
    const flankOffset = 7;

    // Vertical lines k = 1..8
    for (let k = 1; k <= 8; k++) {
        const lx = Math.round((k / 9) * (width - 1));
        for (let r = 0; r < 9; r++) {
            const y0 = Math.max(0, Math.floor((r + 0.25) * cellH));
            const y1 = Math.min(height, Math.ceil((r + 0.75) * cellH));
            let sumScore = 0;
            let samples = 0;

            for (let y = y0; y < y1; y += 2) {
                const flX = Math.max(0, lx - flankOffset);
                const frX = Math.min(width - 1, lx + flankOffset);
                const flankAvg = (grey[y * width + flX] + grey[y * width + frX]) * 0.5;

                let stripSum = 0;
                for (const dx of sampleOffsets) {
                    const x = Math.max(0, Math.min(width - 1, lx + dx));
                    stripSum += Math.abs(flankAvg - grey[y * width + x]);
                }
                sumScore += stripSum;
                samples++;
            }

            const score = samples > 0 ? sumScore / samples : 0;
            if (k === 3 || k === 6) boxScores.push(score);
            else nonBoxScores.push(score);
        }
    }

    // Horizontal lines k = 1..8
    for (let k = 1; k <= 8; k++) {
        const ly = Math.round((k / 9) * (height - 1));
        for (let c = 0; c < 9; c++) {
            const x0 = Math.max(0, Math.floor((c + 0.25) * cellW));
            const x1 = Math.min(width, Math.ceil((c + 0.75) * cellW));
            let sumScore = 0;
            let samples = 0;

            for (let x = x0; x < x1; x += 2) {
                const ftY = Math.max(0, ly - flankOffset);
                const fbY = Math.min(height - 1, ly + flankOffset);
                const flankAvg = (grey[ftY * width + x] + grey[fbY * width + x]) * 0.5;

                let stripSum = 0;
                for (const dy of sampleOffsets) {
                    const y = Math.max(0, Math.min(height - 1, ly + dy));
                    stripSum += Math.abs(flankAvg - grey[y * width + x]);
                }
                sumScore += stripSum;
                samples++;
            }

            const score = samples > 0 ? sumScore / samples : 0;
            if (k === 3 || k === 6) boxScores.push(score);
            else nonBoxScores.push(score);
        }
    }

    const sortedBox = [...boxScores].sort((a, b) => a - b);
    const sortedNonBox = [...nonBoxScores].sort((a, b) => a - b);
    const boxMed = percentile(sortedBox, 0.5);
    const nonBoxMed = percentile(sortedNonBox, 0.5);
    const nonBoxP90 = percentile(sortedNonBox, 0.9);
    const peakLineScore = Math.max(percentile(sortedBox, 0.85), nonBoxP90);

    const thickThresh = (boxMed + nonBoxMed) * 0.5;
    const boxThickCount = boxScores.filter(s => s >= thickThresh).length;
    const nonBoxThickCount = nonBoxScores.filter(s => s >= thickThresh).length;
    const boxThickRatio = boxThickCount / boxScores.length;
    const ratio = nonBoxMed > 0 ? boxMed / nonBoxMed : Infinity;

    const lineDiagnostics = {
        boxMed: Number(boxMed.toFixed(1)),
        nonBoxMed: Number(nonBoxMed.toFixed(1)),
        nonBoxP90: Number(nonBoxP90.toFixed(1)),
        ratio: Number(ratio.toFixed(2)),
        boxThickRatio: Number(boxThickRatio.toFixed(2)),
        nonBoxThickCount,
        peakLineScore: Number(peakLineScore.toFixed(1))
    };

    if (peakLineScore < t.minPeakLineScore) {
        return { mode: "unknown", diagnostics: { iceCells: 0, ...lineDiagnostics } };
    }

    if (
        nonBoxThickCount >= t.irregularMinNonBoxThickCount ||
        boxThickRatio <= t.irregularMaxBoxThickRatio
    ) {
        return { mode: "irregular", diagnostics: { iceCells: 0, ...lineDiagnostics } };
    }

    // Step 2: On Classic 3x3 boards, count cells whose interior has >= 30% cyan-blue ice pixels.
    const insetFrac = 0.20;
    const minIceFrac = 0.30;
    const iceCellPositions = [];

    for (let row = 0; row < 9; row++) {
        for (let col = 0; col < 9; col++) {
            const x0 = Math.max(0, Math.floor((col + insetFrac) * cellW));
            const x1 = Math.min(width, Math.ceil((col + 1 - insetFrac) * cellW));
            const y0 = Math.max(0, Math.floor((row + insetFrac) * cellH));
            const y1 = Math.min(height, Math.ceil((row + 1 - insetFrac) * cellH));

            let sampleCount = 0;
            let iceCount = 0;
            for (let y = y0; y < y1; y += 2) {
                for (let x = x0; x < x1; x += 2) {
                    const o = (y * width + x) * channels;
                    sampleCount++;
                    if (isStrictIcePixel(data[o], data[o + 1], data[o + 2])) {
                        iceCount++;
                    }
                }
            }

            if (sampleCount > 0 && iceCount / sampleCount >= minIceFrac) {
                iceCellPositions.push(`C${col + 1}R${row + 1}`);
            }
        }
    }

    const diagnostics = {
        iceCells: iceCellPositions.length,
        iceSample: iceCellPositions.slice(0, 6),
        ...lineDiagnostics
    };

    if (iceCellPositions.length >= 1) {
        return { mode: "ice", diagnostics };
    }

    if (
        ratio >= t.classicMinBoxToNonBoxRatio &&
        boxThickRatio >= t.classicMinBoxThickRatio &&
        nonBoxThickCount <= t.classicMaxNonBoxThickCount
    ) {
        return { mode: "classic", diagnostics };
    }

    return { mode: "unknown", diagnostics };
}

// ---------- DAILY REQUIREMENT DETECTION (TOP GREY PILL BAR) ----------

const DIGIT_TEMPLATES_8X12 = {
    "0": [
        "..####..", ".##..##.", "##....##", "##....##",
        "##....##", "##....##", "##....##", "##....##",
        "##....##", "##....##", ".##..##.", "..####.."
    ],
    "1": [
        "....###.", "..#####.", ".##..##.", ".....##.",
        ".....##.", ".....##.", ".....##.", ".....##.",
        ".....##.", ".....##.", ".....##.", ".....##."
    ],
    "2": [
        ".#####..", "##...##.", ".....##.", ".....##.",
        "....##..", "...##...", "..##....", ".##.....",
        "##......", "##......", "#######.", "#######."
    ],
    "3": [
        ".#####..", "##...##.", ".....##.", ".....##.",
        "..####..", "..####..", ".....##.", ".....##.",
        ".....##.", "##...##.", ".#####..", "..###..."
    ],
    "4": [
        "....##..", "...###..", "..####..", ".##.##..",
        ".#..##..", "##..##..", "##..##..", "########",
        "########", "....##..", "....##..", "....##.."
    ],
    "5": [
        "######..", "######..", "##......", "##......",
        "######..", "##...##.", ".....##.", ".....##.",
        ".....##.", "##...##.", ".#####..", "..###..."
    ],
    "6": [
        "..####..", ".##..#..", "##......", "##......",
        "######..", "##...##.", "##...##.", "##...##.",
        "##...##.", "##...##.", ".##.##..", "..###..."
    ],
    "7": [
        "########", "########", ".....##.", ".....##.",
        "....##..", "....##..", "...##...", "...##...",
        "..##....", "..##....", ".##.....", ".##....."
    ],
    "8": [
        "..####..", ".##..##.", "##....##", "##....##",
        ".##..##.", "..####..", ".##..##.", "##....##",
        "##....##", "##....##", ".##..##.", "..####.."
    ],
    "9": [
        "..####..", ".##..##.", "##....##", "##....##",
        "##....##", ".##..###", "..######", ".....##.",
        ".....##.", ".....##.", ".##.##..", "..###..."
    ]
};

function isHeaderOrange(r, g, b) {
    return (
        r >= 200 &&
        g >= 60 &&
        g <= 155 &&
        b <= 65 &&
        r - b >= 135
    );
}

function isPillGrey(r, g, b) {
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return maxC - minC <= 28 && lum >= 65 && lum <= 190;
}

function findOrangeHeaderBandsLocal(data, width, height, channels) {
    const minRowHits = Math.round(width * 0.45);
    const bands = [];
    let top = -1;
    let bottom = -1;

    for (let y = 0; y < height; y++) {
        let hits = 0;
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * channels;
            if (isHeaderOrange(data[o], data[o + 1], data[o + 2])) hits++;
        }

        if (hits >= minRowHits) {
            if (top === -1) top = y;
            bottom = y;
        } else if (top !== -1) {
            if (bottom - top + 1 >= 16) {
                bands.push({ top, bottom });
            }
            top = -1;
            bottom = -1;
        }
    }

    if (top !== -1 && bottom - top + 1 >= 16) {
        bands.push({ top, bottom });
    }

    const results = [];
    for (const band of bands) {
        const bandH = band.bottom - band.top + 1;
        const minColHits = Math.round(bandH * 0.5);
        let left = -1;
        let right = -1;

        for (let x = 0; x < width; x++) {
            let hits = 0;
            for (let y = band.top; y <= band.bottom; y++) {
                const o = (y * width + x) * channels;
                if (isHeaderOrange(data[o], data[o + 1], data[o + 2])) hits++;
            }
            if (hits >= minColHits) {
                if (left === -1) left = x;
                right = x;
            }
        }

        if (left !== -1 && right - left >= 200) {
            results.push({
                left,
                top: band.top,
                right: right + 1,
                bottom: band.bottom + 1,
                width: right - left + 1,
                height: bandH
            });
        }
    }

    return results;
}

function findHeaderAndPillLocal(data, width, height, channels) {
    const headers = findOrangeHeaderBandsLocal(data, width, height, channels);

    // Check bottom-most band first so an orange ad creative above the header cannot shadow the real bar.
    for (let i = headers.length - 1; i >= 0; i--) {
        const pill = findGreyPillLocal(data, width, height, channels, headers[i]);
        if (pill) {
            return { headerLocal: headers[i], pillLocal: pill };
        }
    }

    return {
        headerLocal: headers.length > 0 ? headers[headers.length - 1] : null,
        pillLocal: findGreyPillLocal(data, width, height, channels, null)
    };
}

function findGreyPillLocal(data, width, height, channels, header) {
    const yStart = header ? header.bottom : 0;
    const yEnd = header ? Math.min(height, header.bottom + 85) : height;
    const refWidth = header ? header.width : width;
    const minRowHits = Math.round(refWidth * 0.25);

    let bestBand = null;
    let curTop = -1;

    for (let y = yStart; y <= yEnd; y++) {
        let qualifies = false;
        if (y < yEnd) {
            let hits = 0;
            const xMin = header ? header.left : 0;
            const xMax = header ? header.right : width;
            for (let x = xMin; x < xMax; x++) {
                const o = (y * width + x) * channels;
                if (isPillGrey(data[o], data[o + 1], data[o + 2])) hits++;
            }
            qualifies = hits >= minRowHits;
        }

        if (qualifies && curTop === -1) {
            curTop = y;
        } else if (!qualifies && curTop !== -1) {
            const bandH = y - curTop;
            if (bandH >= 14 && bandH <= 75) {
                if (!bestBand || bandH > bestBand.height) {
                    bestBand = { top: curTop, bottom: y, height: bandH };
                }
            }
            curTop = -1;
        }
    }

    if (!bestBand) return null;

    const colFlags = new Array(width).fill(false);
    const minColHits = Math.max(4, Math.round(bestBand.height * 0.55));
    for (let x = 0; x < width; x++) {
        let hits = 0;
        for (let y = bestBand.top; y < bestBand.bottom; y++) {
            const o = (y * width + x) * channels;
            if (isPillGrey(data[o], data[o + 1], data[o + 2])) hits++;
        }
        colFlags[x] = hits >= minColHits;
    }

    const runs = findRuns(colFlags, Math.round(refWidth * 0.25));
    if (runs.length === 0) return null;

    const refCenterX = header ? (header.left + header.right) / 2 : width / 2;
    runs.sort((a, b) => {
        const lenDiff = (b.end - b.start) - (a.end - a.start);
        if (Math.abs(lenDiff) > 40) return lenDiff;
        return Math.abs((a.start + a.end) / 2 - refCenterX) - Math.abs((b.start + b.end) / 2 - refCenterX);
    });

    const run = runs[0];
    const centerX = (run.start + run.end) / 2;
    if (header && Math.abs(centerX - refCenterX) > header.width * 0.14) {
        return null;
    }

    return {
        left: run.start,
        top: bestBand.top,
        right: run.end,
        bottom: bestBand.bottom,
        width: run.end - run.start,
        height: bestBand.height
    };
}

function extractMaskComponents8(mask, width, height, minArea = 3) {
    const visited = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);
    const comps = [];

    for (let start = 0; start < width * height; start++) {
        if (!mask[start] || visited[start]) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;

        let minX = width;
        let maxX = 0;
        let minY = height;
        let maxY = 0;

        while (head < tail) {
            const idx = queue[head++];
            const x = idx % width;
            const y = Math.floor(idx / width);
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;

            for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= height) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    if (dx === 0 && dy === 0) continue;
                    const nx = x + dx;
                    if (nx < 0 || nx >= width) continue;
                    const ni = ny * width + nx;
                    if (mask[ni] && !visited[ni]) {
                        visited[ni] = 1;
                        queue[tail++] = ni;
                    }
                }
            }
        }

        if (tail < minArea) continue;

        const w = maxX - minX + 1;
        const h = maxY - minY + 1;
        const grid = new Uint8Array(w * h);
        for (let i = 0; i < tail; i++) {
            const idx = queue[i];
            const gx = (idx % width) - minX;
            const gy = Math.floor(idx / width) - minY;
            grid[gy * w + gx] = 1;
        }

        comps.push({
            left: minX,
            top: minY,
            right: maxX + 1,
            bottom: maxY + 1,
            width: w,
            height: h,
            centerX: (minX + maxX) / 2,
            centerY: (minY + maxY) / 2,
            area: tail,
            hasDotAbove: false,
            grid
        });
    }

    comps.sort((a, b) => a.left - b.left);
    return comps;
}

function splitMergedGlyphIfWide(comp, capH) {
    if (comp.width <= capH * 1.02 || comp.width < 8) return [comp];

    const { grid, width: w, height: h } = comp;
    const colSum = new Int32Array(w);
    for (let x = 0; x < w; x++) {
        let s = 0;
        for (let y = 0; y < h; y++) s += grid[y * w + x];
        colSum[x] = s;
    }

    const lo = Math.max(2, Math.floor(w * 0.18));
    const hi = Math.min(w - 3, Math.ceil(w * 0.82));
    let bestX = -1;
    let bestVal = Infinity;
    for (let x = lo; x <= hi; x++) {
        if (colSum[x] < bestVal) {
            bestVal = colSum[x];
            bestX = x;
        }
    }

    if (bestX === -1 || bestVal > Math.max(2, Math.floor(h * 0.28))) {
        return [comp];
    }

    const parts = [];
    for (const [x0, x1] of [[0, bestX], [bestX + 1, w]]) {
        const subW = x1 - x0;
        if (subW < 2) continue;
        let minY = h;
        let maxY = -1;
        let minX = subW;
        let maxX = -1;
        let area = 0;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < subW; x++) {
                if (grid[y * w + (x0 + x)]) {
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    area++;
                }
            }
        }
        if (area < 3) continue;
        const cw = maxX - minX + 1;
        const ch = maxY - minY + 1;
        const subGrid = new Uint8Array(cw * ch);
        for (let y = 0; y < ch; y++) {
            for (let x = 0; x < cw; x++) {
                subGrid[y * cw + x] = grid[(minY + y) * w + (x0 + minX + x)];
            }
        }
        const sub = {
            left: comp.left + x0 + minX,
            top: comp.top + minY,
            right: comp.left + x0 + maxX + 1,
            bottom: comp.top + maxY + 1,
            width: cw,
            height: ch,
            centerX: comp.left + x0 + (minX + maxX) / 2,
            centerY: comp.top + (minY + maxY) / 2,
            area,
            hasDotAbove: false,
            grid: subGrid
        };
        parts.push(...splitMergedGlyphIfWide(sub, capH));
    }

    return parts.length ? parts : [comp];
}

function countGlyphHoles(grid, w, h) {
    const pw = w + 2;
    const ph = h + 2;
    const padded = new Uint8Array(pw * ph);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            padded[(y + 1) * pw + (x + 1)] = grid[y * w + x];
        }
    }

    const visited = new Uint8Array(pw * ph);
    const queue = new Int32Array(pw * ph);
    const flood = (sx, sy) => {
        let head = 0;
        let tail = 0;
        const sIdx = sy * pw + sx;
        visited[sIdx] = 1;
        queue[tail++] = sIdx;
        let sumY = 0;
        let minY = ph;
        let maxY = 0;

        while (head < tail) {
            const idx = queue[head++];
            const x = idx % pw;
            const y = Math.floor(idx / pw);
            sumY += y - 1;
            if (y - 1 < minY) minY = y - 1;
            if (y - 1 > maxY) maxY = y - 1;

            if (x > 0 && !padded[idx - 1] && !visited[idx - 1]) {
                visited[idx - 1] = 1;
                queue[tail++] = idx - 1;
            }
            if (x + 1 < pw && !padded[idx + 1] && !visited[idx + 1]) {
                visited[idx + 1] = 1;
                queue[tail++] = idx + 1;
            }
            if (y > 0 && !padded[idx - pw] && !visited[idx - pw]) {
                visited[idx - pw] = 1;
                queue[tail++] = idx - pw;
            }
            if (y + 1 < ph && !padded[idx + pw] && !visited[idx + pw]) {
                visited[idx + pw] = 1;
                queue[tail++] = idx + pw;
            }
        }
        return {
            area: tail,
            centerY: tail > 0 ? sumY / tail / Math.max(1, h - 1) : 0.5,
            heightFrac: h > 0 ? (maxY - minY + 1) / h : 0
        };
    };

    // Border background
    flood(0, 0);

    const holes = [];
    for (let y = 1; y <= h; y++) {
        for (let x = 1; x <= w; x++) {
            const idx = y * pw + x;
            if (!padded[idx] && !visited[idx]) {
                const info = flood(x, y);
                if (info.area >= 2) holes.push(info);
            }
        }
    }

    return holes;
}

function resampleGrid(grid, srcW, srcH, dstW = 8, dstH = 12) {
    const out = new Uint8Array(dstW * dstH);
    for (let ty = 0; ty < dstH; ty++) {
        const y0 = (ty / dstH) * srcH;
        const y1 = ((ty + 1) / dstH) * srcH;
        for (let tx = 0; tx < dstW; tx++) {
            const x0 = (tx / dstW) * srcW;
            const x1 = ((tx + 1) / dstW) * srcW;

            let sum = 0;
            let cnt = 0;
            const iy0 = Math.floor(y0);
            const iy1 = Math.min(srcH - 1, Math.floor(Math.max(y0, y1 - 0.001)));
            const ix0 = Math.floor(x0);
            const ix1 = Math.min(srcW - 1, Math.floor(Math.max(x0, x1 - 0.001)));

            for (let sy = iy0; sy <= iy1; sy++) {
                for (let sx = ix0; sx <= ix1; sx++) {
                    const ox = Math.min(x1, sx + 1) - Math.max(x0, sx);
                    const oy = Math.min(y1, sy + 1) - Math.max(y0, sy);
                    const weight = Math.max(0.01, ox * oy);
                    sum += grid[sy * srcW + sx] * weight;
                    cnt += weight;
                }
            }
            out[ty * dstW + tx] = cnt > 0 && sum / cnt >= 0.42 ? 1 : 0;
        }
    }
    return out;
}

function templateIoU(grid, digit) {
    const rows = DIGIT_TEMPLATES_8X12[digit];
    let inter = 0;
    let union = 0;
    for (let y = 0; y < 12; y++) {
        for (let x = 0; x < 8; x++) {
            const a = grid[y * 8 + x];
            const b = rows[y][x] === "#" ? 1 : 0;
            if (a && b) inter++;
            if (a || b) union++;
        }
    }
    return union > 0 ? inter / union : 0;
}

function boxFill(grid, x0, x1, y0, y1) {
    let filled = 0;
    let total = 0;
    for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
            if (grid[y * 8 + x]) filled++;
            total++;
        }
    }
    return total > 0 ? filled / total : 0;
}

function scoreSlashComponent(comp, capH) {
    if (comp.height < capH * 0.85) return -1;
    const holes = countGlyphHoles(comp.grid, comp.width, comp.height);
    if (holes.length > 0) return -1;

    const { grid, width: w, height: h } = comp;
    const topBand = Math.max(1, Math.round(h * 0.25));
    const botStart = Math.min(h - 1, h - topBand);

    let topSumX = 0;
    let topCnt = 0;
    let botSumX = 0;
    let botCnt = 0;
    let topRowMax = 0;
    let botRowMax = 0;

    for (let y = 0; y < topBand; y++) {
        let rowCnt = 0;
        for (let x = 0; x < w; x++) {
            if (grid[y * w + x]) {
                topSumX += x;
                topCnt++;
                rowCnt++;
            }
        }
        if (rowCnt > topRowMax) topRowMax = rowCnt;
    }

    for (let y = botStart; y < h; y++) {
        let rowCnt = 0;
        for (let x = 0; x < w; x++) {
            if (grid[y * w + x]) {
                botSumX += x;
                botCnt++;
                rowCnt++;
            }
        }
        if (rowCnt > botRowMax) botRowMax = rowCnt;
    }

    if (topCnt === 0 || botCnt === 0) return -1;
    const topCX = topSumX / topCnt;
    const botCX = botSumX / botCnt;
    const slant = (topCX - botCX) / Math.max(1, w);
    const topWidthFrac = topRowMax / Math.max(1, w);
    const botWidthFrac = botRowMax / Math.max(1, w);

    // "/" tilts bottom-left -> top-right and has no wide flat top or bottom bar
    if (slant < 0.22 || topWidthFrac > 0.58 || botWidthFrac > 0.58) return -1;

    return slant + (comp.height / capH) * 0.2 - Math.abs(topWidthFrac - 0.25) * 0.5;
}

function maxRowFill(grid, y0, y1) {
    let best = 0;
    for (let y = y0; y <= y1; y++) {
        let filled = 0;
        for (let x = 0; x < 8; x++) {
            if (grid[y * 8 + x]) filled++;
        }
        const fill = filled / 8;
        if (fill > best) best = fill;
    }
    return best;
}

function classifyDigitComponent(comp) {
    const aspect = comp.width / Math.max(1, comp.height);
    const holes = countGlyphHoles(comp.grid, comp.width, comp.height);
    const g8 = resampleGrid(comp.grid, comp.width, comp.height, 8, 12);

    if (holes.length === 0 && aspect <= 0.46) {
        return {
            digit: "1",
            confidence: 0.94,
            margin: 0.94,
            runnerUp: null,
            aspect: Number(aspect.toFixed(2)),
            holes: 0
        };
    }

    const scores = {};
    for (let d = 0; d <= 9; d++) {
        const key = String(d);
        scores[key] = templateIoU(g8, key);
    }

    const topBar = boxFill(g8, 0, 7, 0, 1);
    const botBar = boxFill(g8, 0, 7, 10, 11);
    const topLeft = boxFill(g8, 0, 1, 0, 2);
    const upLeftStem = boxFill(g8, 0, 2, 2, 4);
    const upRight = boxFill(g8, 5, 7, 2, 4);
    const lowLeft = boxFill(g8, 0, 2, 7, 9);
    const lowRight = boxFill(g8, 5, 7, 7, 9);

    // Sample strictly below "4"'s crossbar (rows 10..11) so the crossbar does not inflate left-side fill.
    const belowBarLeft = boxFill(g8, 0, 2, 10, 11);
    const crossBarPair = Math.max(
        boxFill(g8, 0, 7, 6, 7),
        boxFill(g8, 0, 7, 7, 8),
        boxFill(g8, 0, 7, 8, 9)
    );
    const crossBarPeak = maxRowFill(g8, 6, 9);
    const isFourShape =
        (crossBarPair >= 0.62 || crossBarPeak >= 0.75) &&
        belowBarLeft <= 0.17 &&
        topLeft <= 0.25 &&
        botBar <= 0.42;

    if (holes.length >= 2) {
        scores["8"] += 0.55;
    } else if (holes.length === 1) {
        const hole = holes[0];
        if (isFourShape) {
            // Check "4" before the centerY >= 0.54 "6" branch because a triangle's centroid sits low.
            scores["4"] += 0.48;
        } else if (hole.heightFrac >= 0.52) {
            scores["0"] += 0.50;
        } else if (hole.centerY >= 0.54) {
            scores["6"] += 0.42;
            scores["0"] += 0.05;
        } else if (hole.centerY <= 0.46) {
            scores["9"] += 0.35;
        } else {
            scores["4"] += crossBarPair >= 0.62 && belowBarLeft <= 0.25 ? 0.35 : 0.08;
            scores["0"] += hole.heightFrac >= 0.40 ? 0.20 : 0;
            scores["8"] += 0.12;
        }
        // Penalize hole-free digits mildly rather than zeroing out in case anti-aliasing closed a gap
        for (const k of ["1", "2", "3", "5", "7"]) scores[k] -= 0.25;
    } else {
        if (aspect <= 0.52) scores["1"] += 0.25;
        else scores["1"] -= 0.20;

        if (isFourShape) scores["4"] += 0.35;
        if (botBar >= 0.72 && lowLeft >= 0.40) scores["2"] += 0.25;
        if (topBar >= 0.68 && botBar <= 0.40 && lowRight <= 0.25) scores["7"] += 0.32;
        if (topBar >= 0.64 && upLeftStem >= 0.50 && upRight <= 0.28) scores["5"] += 0.28;
        if (upLeftStem <= 0.28 && lowLeft <= 0.32 && upRight >= 0.45 && lowRight >= 0.45) {
            scores["3"] += 0.26;
        }
        scores["0"] -= 0.25;
        scores["8"] -= 0.25;
    }

    const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    const [bestDigit, bestScore] = ranked[0];
    const runnerUp = ranked[1] ? ranked[1][0] : null;
    const margin = ranked[1] ? bestScore - ranked[1][1] : bestScore;
    const confidence = Math.max(0.1, Math.min(0.99, bestScore * 0.65 + margin * 0.9));

    return {
        digit: bestDigit,
        confidence: Number(confidence.toFixed(2)),
        margin: Number(margin.toFixed(2)),
        runnerUp,
        aspect: Number(aspect.toFixed(2)),
        holes: holes.length,
        holeCenterY: holes.length > 0 ? Number(holes[0].centerY.toFixed(2)) : null,
        crossBarPair: Number(crossBarPair.toFixed(2)),
        crossBarPeak: Number(crossBarPeak.toFixed(2)),
        belowBarLeft: Number(belowBarLeft.toFixed(2)),
        topLeft: Number(topLeft.toFixed(2)),
        botBar: Number(botBar.toFixed(2))
    };
}

function classifyRequirementWord(wordComps, capTop, baseBottom, capH) {
    if (!wordComps.length) return { type: "unknown", confidence: 0, diagnostics: {} };

    const wordLeft = wordComps[0].left;
    const wordRight = wordComps[wordComps.length - 1].right;
    const wordW = Math.max(1, wordRight - wordLeft);
    const widthRatio = wordW / Math.max(1, capH);
    const glyphCount = wordComps.length;

    const ascenders = wordComps.filter(
        c => c.top <= capTop + capH * 0.22 && c.height >= capH * 0.78
    );
    const descenders = wordComps.filter(
        c => c.bottom >= baseBottom + capH * 0.14
    );
    const hasDot = wordComps.some(c => c.hasDotAbove);
    const ascPositions = ascenders.map(c => Number(((c.centerX - wordLeft) / wordW).toFixed(2)));

    const scores = {
        columns: 0,
        rows: 0,
        blocks: 0,
        regions: 0
    };

    // "rows": 4 chars, flat (0 ascenders, 0 descenders, no dot), widthRatio ~2.1–3.1
    if (ascenders.length === 0) scores.rows += 3.0;
    else scores.rows -= ascenders.length * 1.6;
    if (descenders.length === 0) scores.rows += 1.5;
    else scores.rows -= 2.5;
    if (!hasDot) scores.rows += 0.5;
    if (widthRatio >= 1.9 && widthRatio <= 3.35) scores.rows += 2.5;
    else if (widthRatio > 3.6) scores.rows -= 2.5;
    scores.rows -= Math.abs(glyphCount - 4) * 0.5;

    // "columns": 7 chars, 1 ascender ("l" around 0.20–0.46), 0 descenders, widthRatio ~3.7–5.5
    if (ascenders.length === 1) {
        scores.columns += 3.0;
        if (ascPositions[0] >= 0.18 && ascPositions[0] <= 0.48) scores.columns += 1.5;
    } else {
        scores.columns -= Math.abs(ascenders.length - 1) * 1.8;
    }
    if (descenders.length === 0) scores.columns += 1.5;
    else scores.columns -= 2.5;
    if (!hasDot) scores.columns += 0.5;
    if (widthRatio >= 3.5 && widthRatio <= 5.8) scores.columns += 2.5;
    else if (widthRatio < 3.2) scores.columns -= 2.5;
    scores.columns -= Math.abs(glyphCount - 7) * 0.45;

    // "blocks": 6 chars, 3 ascenders (b, l, k), 0 descenders, widthRatio ~2.8–4.4
    if (ascenders.length >= 2) {
        scores.blocks += 2.5 + (ascenders.length === 3 ? 1.5 : 0);
    } else {
        scores.blocks -= (2 - ascenders.length) * 2.0;
    }
    if (descenders.length === 0) scores.blocks += 1.5;
    else scores.blocks -= 2.5;
    if (!hasDot) scores.blocks += 0.5;
    if (widthRatio >= 2.7 && widthRatio <= 4.5) scores.blocks += 2.2;
    scores.blocks -= Math.abs(glyphCount - 6) * 0.45;

    // "regions": 7 chars, 0 ascenders, 1 descender ("g"), dot above "i", widthRatio ~3.1–4.9
    if (descenders.length >= 1) scores.regions += 3.2;
    else scores.regions -= 2.0;
    if (hasDot) scores.regions += 2.0;
    if (ascenders.length === 0) scores.regions += 1.5;
    else scores.regions -= 1.2;
    if (widthRatio >= 3.0 && widthRatio <= 5.1) scores.regions += 2.2;
    scores.regions -= Math.abs(glyphCount - 7) * 0.45;

    const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    const [bestType, bestScore] = ranked[0];
    const margin = ranked[1] ? bestScore - ranked[1][1] : bestScore;

    const diagnostics = {
        glyphCount,
        widthRatio: Number(widthRatio.toFixed(2)),
        ascenders: ascenders.length,
        ascPositions,
        descenders: descenders.length,
        hasDot,
        scores: Object.fromEntries(ranked.map(([k, v]) => [k, Number(v.toFixed(2))]))
    };

    if (bestScore < 4.5 || margin < 1.2) {
        return { type: "unknown", confidence: 0, diagnostics };
    }

    const confidence = Math.max(0.3, Math.min(0.99, 0.55 + margin * 0.1));
    return { type: bestType, confidence: Number(confidence.toFixed(2)), diagnostics };
}

async function detectDailyRequirement(
    screenBuffer,
    calibration = null,
    dailyCal = null,
    boardRect = null,
    { saveDebugOnFail = true, saveDebugOnLowConf = true } = {}
) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect(calibration);
    const regionPadX = Math.max(120, Math.round(activeBoard.width * 0.25));
    const bandTop = Math.max(
        0,
        activeBoard.top - Math.max(260, Math.round(activeBoard.height * 0.55))
    );
    const bandBottom = Math.max(bandTop + 40, Math.round(activeBoard.top - 8));
    const topBand = clampRect(
        {
            left: activeBoard.left - regionPadX,
            top: bandTop,
            width: activeBoard.width + regionPadX * 2,
            height: bandBottom - bandTop
        },
        imgW,
        imgH
    );

    const { data, info, rect } = await extractRawRegion(screenBuffer, topBand);
    const { width, height, channels } = info;

    const { headerLocal, pillLocal } = findHeaderAndPillLocal(data, width, height, channels);

    const headerRect = headerLocal
        ? {
              left: rect.left + headerLocal.left,
              top: rect.top + headerLocal.top,
              width: headerLocal.width,
              height: headerLocal.height
          }
        : null;

    if (!pillLocal) {
        if (saveDebugOnFail) {
            const boxes = headerRect ? [{ rect: headerRect, color: "#ff8800" }] : [];
            await renderCalibrationOverlay(
                screenBuffer,
                { left: 0, top: 0, width: imgW, height: imgH },
                boxes,
                DEBUG_DAILY_REQ_FILE
            );
        }
        return {
            found: false,
            type: "unknown",
            current: null,
            target: null,
            needed: null,
            confidence: 0,
            reason: "Top grey requirement pill bar not detected."
        };
    }

    const pillRect = {
        left: rect.left + pillLocal.left,
        top: rect.top + pillLocal.top,
        width: pillLocal.width,
        height: pillLocal.height
    };

    const padX = Math.max(8, Math.round(pillRect.width * 0.025));
    const padY = Math.max(2, Math.round(pillRect.height * 0.08));
    const leftZoneRect = clampRect(
        {
            left: pillRect.left + padX,
            top: pillRect.top + padY,
            width: Math.max(30, Math.round(pillRect.width * 0.54) - padX),
            height: Math.max(10, pillRect.height - padY * 2)
        },
        imgW,
        imgH
    );

    const zone = await extractRawRegion(screenBuffer, leftZoneRect);
    const zw = zone.info.width;
    const zh = zone.info.height;
    const zch = zone.info.channels;
    const total = zw * zh;

    const rHist = new Uint32Array(256);
    const gHist = new Uint32Array(256);
    const bHist = new Uint32Array(256);
    const lumArr = new Uint8Array(total);
    const distArr = new Uint16Array(total);
    const distHist = new Uint32Array(768);

    for (let i = 0; i < total; i++) {
        const o = i * zch;
        const r = zone.data[o];
        const g = zone.data[o + 1];
        const b = zone.data[o + 2];
        rHist[r]++;
        gHist[g]++;
        bHist[b]++;
        lumArr[i] = Math.round(r * 0.299 + g * 0.587 + b * 0.114);
    }

    const bgR = medianFromHist(rHist, total);
    const bgG = medianFromHist(gHist, total);
    const bgB = medianFromHist(bHist, total);
    const bgLum = Math.round(bgR * 0.299 + bgG * 0.587 + bgB * 0.114);
    const bgRGB = `${bgR},${bgG},${bgB}`;

    for (let i = 0; i < total; i++) {
        const o = i * zch;
        const dist =
            Math.abs(zone.data[o] - bgR) +
            Math.abs(zone.data[o + 1] - bgG) +
            Math.abs(zone.data[o + 2] - bgB);
        distArr[i] = dist;
        distHist[dist]++;
    }

    let p99Dist = 0;
    let acc = 0;
    const target99 = Math.floor(total * 0.99);
    for (let v = 0; v < 768; v++) {
        acc += distHist[v];
        if (acc >= target99) {
            p99Dist = v;
            break;
        }
    }

    const distThresh = Math.max(48, Math.min(125, Math.round(p99Dist * 0.35)));
    const mask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        const o = i * zch;
        const r = zone.data[o];
        const g = zone.data[o + 1];
        const b = zone.data[o + 2];

        const isBrighter = lumArr[i] >= bgLum + 18 && distArr[i] >= distThresh;
        // Captures green in-progress text (e.g., "2/3 blocks") even when luminance sits close to bgLum
        const isGreenText =
            g - r >= 20 &&
            g - b >= 16 &&
            g >= bgG + 8 &&
            distArr[i] >= 38;

        if (isBrighter || isGreenText) mask[i] = 1;
    }

    const rawComps = extractMaskComponents8(mask, zw, zh, 3);
    const saveRequirementDebugOverlay = async () => {
        const boxes = [
            ...(headerRect ? [{ rect: headerRect, color: "#ff8800" }] : []),
            { rect: pillRect, color: "#00ffff" },
            { rect: leftZoneRect, color: "#ffff00" },
            ...rawComps.map(c => ({
                rect: {
                    left: leftZoneRect.left + c.left,
                    top: leftZoneRect.top + c.top,
                    width: c.width,
                    height: c.height
                },
                color: "#ff33ff"
            }))
        ];
        await renderCalibrationOverlay(
            screenBuffer,
            { left: 0, top: 0, width: imgW, height: imgH },
            boxes,
            DEBUG_DAILY_REQ_FILE
        );
    };

    const failWithDebug = async (reason, diagnostics = {}) => {
        if (saveDebugOnFail) {
            await saveRequirementDebugOverlay();
        }
        return {
            found: false,
            type: "unknown",
            current: null,
            target: null,
            needed: null,
            confidence: 0,
            pillRect,
            reason,
            diagnostics
        };
    };

    if (rawComps.length < 5) {
        return failWithDebug(`Too few text components (${rawComps.length}) in requirement bar.`, {
            bgRGB,
            bgLum,
            p99Dist,
            distThresh
        });
    }

    // Separate tiny dots (e.g., dot above "i" in "regions") and attach to stems underneath
    const heightsSorted = rawComps.map(c => c.height).sort((a, b) => a - b);
    const refH = percentile(heightsSorted, 0.75);
    const dots = [];
    const mainComps = [];

    for (const c of rawComps) {
        if (c.height <= refH * 0.35 && c.width <= refH * 0.45 && c.centerY < zh * 0.45) {
            dots.push(c);
        } else {
            mainComps.push(c);
        }
    }

    for (const dot of dots) {
        const stem = mainComps.find(
            c =>
                dot.bottom <= c.top + 5 &&
                dot.centerX >= c.left - 3 &&
                dot.centerX <= c.right + 3
        );
        if (stem) stem.hasDotAbove = true;
    }

    mainComps.sort((a, b) => a.left - b.left);

    // Split left token ("0/3") and right token ("columns" / "rows" / etc.) at the widest gap
    let splitIdx = -1;
    let bestGap = -1;
    for (let i = 1; i < mainComps.length; i++) {
        const gap = mainComps[i].left - mainComps[i - 1].right;
        if (gap > bestGap) {
            bestGap = gap;
            splitIdx = i;
        }
    }

    if (splitIdx <= 0 || splitIdx >= mainComps.length) {
        return failWithDebug("Could not separate count ('X/Y') from requirement word.");
    }

    let leftComps = mainComps.slice(0, splitIdx);
    const rightComps = mainComps.slice(splitIdx);

    // Baseline and cap height derived directly from the left token ("0/3")
    const capTop = Math.min(...leftComps.map(c => c.top));
    const bottoms = leftComps.map(c => c.bottom).sort((a, b) => a - b);
    const baseBottom = percentile(bottoms, 0.6);
    const capH = Math.max(7, baseBottom - capTop);

    // Split any tightly kerned merged glyphs in the left token
    leftComps = leftComps.flatMap(c => splitMergedGlyphIfWide(c, capH));
    leftComps.sort((a, b) => a.left - b.left);

    // Locate "/" separator between current and target digits
    let slashIdx = -1;
    let bestSlashScore = -1;
    for (let i = 1; i < leftComps.length - 1; i++) {
        const sc = scoreSlashComponent(leftComps[i], capH);
        if (sc > bestSlashScore) {
            bestSlashScore = sc;
            slashIdx = i;
        }
    }

    if (slashIdx === -1) {
        return failWithDebug("Could not locate '/' separator in requirement count.", {
            leftCount: leftComps.length,
            capH,
            bestGap
        });
    }

    const currentInfo = leftComps.slice(0, slashIdx).map(classifyDigitComponent);
    const targetInfo = leftComps.slice(slashIdx + 1).map(classifyDigitComponent);
    const currentStr = currentInfo.map(d => d.digit).join("");
    const targetStr = targetInfo.map(d => d.digit).join("");
    const current = Number(currentStr);
    const target = Number(targetStr);

    const wordInfo = classifyRequirementWord(rightComps, capTop, baseBottom, capH);
    const countValid =
        Number.isInteger(current) &&
        Number.isInteger(target) &&
        current >= 0 &&
        target >= 1 &&
        target <= 81 &&
        current <= target;

    if (!countValid || wordInfo.type === "unknown" || wordInfo.confidence < LOW_WORD_CONF_THRESHOLD) {
        return failWithDebug(
            `Parsed requirement uncertain: "${currentStr}/${targetStr} ${wordInfo.type}" (wordConf=${wordInfo.confidence})`,
            {
                bgRGB,
                bgLum,
                p99Dist,
                distThresh,
                capH,
                bestGap,
                currentInfo,
                targetInfo,
                wordDiagnostics: wordInfo.diagnostics
            }
        );
    }

    const digitConfs = [...currentInfo, ...targetInfo].map(d => d.confidence);
    const minDigitConf = Number(Math.min(...digitConfs).toFixed(2));
    const overallConf = Number(Math.min(minDigitConf, wordInfo.confidence).toFixed(2));
    const lowDigitConfidence = minDigitConf < LOW_DIGIT_CONF_THRESHOLD;
    const parsedNeeded = Math.max(0, target - current);
    const safeNeeded = lowDigitConfidence && parsedNeeded > 1 ? 1 : parsedNeeded;

    const diagnostics = {
        capH,
        bgRGB,
        bgLum,
        p99Dist,
        distThresh,
        currentInfo,
        targetInfo,
        wordDiagnostics: wordInfo.diagnostics
    };

    if (lowDigitConfidence) {
        if (saveDebugOnLowConf) {
            await saveRequirementDebugOverlay();
        }
        console.warn(
            `  [Low digit conf=${minDigitConf}] Parsed "${current}/${target} ${wordInfo.type}"; ` +
            `stepping 1 group at a time and saved debug-daily-requirement.png. ` +
            `Digits=${JSON.stringify({ currentInfo, targetInfo })}`
        );
    }

    return {
        found: true,
        type: wordInfo.type,
        current,
        target,
        needed: safeNeeded,
        parsedNeeded,
        confidence: overallConf,
        digitConfidence: minDigitConf,
        wordConfidence: wordInfo.confidence,
        lowConfidence: overallConf < LOW_DIGIT_CONF_THRESHOLD,
        lowDigitConfidence,
        rawText: lowDigitConfidence
            ? `${current}/${target} ${wordInfo.type} [low digit conf; stepping 1 group at a time]`
            : `${current}/${target} ${wordInfo.type}`,
        pillRect,
        diagnostics
    };
}

// ---------- TARGETED DAILY ENTRY (ROWS / COLUMNS / BLOCKS / REGIONS) ----------

function buildTargetedEntryPlan(
    original,
    solution,
    requirement,
    { mask = null, skipGroups = new Set() } = {}
) {
    const type = requirement?.found ? requirement.type : "unknown";
    const hasValidMask = Array.isArray(mask) && mask.length === 81;
    // Irregular Sudoku labels its irregular regions "blocks" in the top pill bar.
    const useIrregularRegions =
        hasValidMask && (type === "regions" || type === "blocks");
    const groups = [];

    if (type === "columns") {
        for (let col = 0; col < 9; col++) {
            const label = `C${col + 1}`;
            if (skipGroups.has(label)) continue;
            const cells = [];
            for (let row = 0; row < 9; row++) {
                const index = row * 9 + col;
                if (original[index] === 0) {
                    cells.push({ index, row, col, digit: solution[index] });
                }
            }
            if (cells.length > 0) groups.push({ label, cells });
        }
    } else if (type === "rows") {
        for (let row = 0; row < 9; row++) {
            const label = `R${row + 1}`;
            if (skipGroups.has(label)) continue;
            const cells = [];
            for (let col = 0; col < 9; col++) {
                const index = row * 9 + col;
                if (original[index] === 0) {
                    cells.push({ index, row, col, digit: solution[index] });
                }
            }
            if (cells.length > 0) groups.push({ label, cells });
        }
    } else if (useIrregularRegions) {
        const regionIds = [...new Set(mask)].sort((a, b) => a - b);
        for (const id of regionIds) {
            const label = `G${id}`;
            if (skipGroups.has(label)) continue;
            const cells = [];
            for (let index = 0; index < 81; index++) {
                if (mask[index] === id && original[index] === 0) {
                    cells.push({
                        index,
                        row: Math.floor(index / 9),
                        col: index % 9,
                        digit: solution[index]
                    });
                }
            }
            if (cells.length > 0) groups.push({ label, cells });
        }
    } else if (type === "blocks") {
        for (let br = 0; br < 3; br++) {
            for (let bc = 0; bc < 3; bc++) {
                const boxNum = br * 3 + bc + 1;
                const label = `B${boxNum}`;
                if (skipGroups.has(label)) continue;
                const cells = [];
                for (let r = br * 3; r < br * 3 + 3; r++) {
                    for (let c = bc * 3; c < bc * 3 + 3; c++) {
                        const index = r * 9 + c;
                        if (original[index] === 0) {
                            cells.push({ index, row: r, col: c, digit: solution[index] });
                        }
                    }
                }
                if (cells.length > 0) groups.push({ label, cells });
            }
        }
    }

    if (groups.length === 0) {
        // Fallback: full board in row-major order (safety checks still stop immediately on victory)
        const cells = [];
        for (let row = 0; row < 9; row++) {
            for (let col = 0; col < 9; col++) {
                const index = row * 9 + col;
                if (original[index] === 0) {
                    cells.push({ index, row, col, digit: solution[index] });
                }
            }
        }
        return {
            strategy: "full_board_fallback",
            primaryGroups: cells.length > 0 ? [{ label: "ALL", cells }] : [],
            backupGroups: []
        };
    }

    // Prioritize groups with the fewest empty cells remaining
    groups.sort((a, b) => a.cells.length - b.cells.length);
    const needed = Math.max(1, requirement?.needed ?? 1);

    return {
        strategy: useIrregularRegions && type === "blocks" ? "irregular_regions" : type,
        primaryGroups: groups.slice(0, needed),
        backupGroups: groups.slice(needed)
    };
}

async function enterTargetedSolution({
    groups,
    calibration,
    boardRect,
    delays,
    safetyCheckEvery = 8,
    focusDelayMs = 600,
    signal = null
}) {
    const enteredQueue = [];
    const enteredLabels = [];
    let completedEarly = false;

    const firstCell =
        groups.find(group => group.cells && group.cells.length > 0)?.cells[0] || null;

    if (focusDelayMs > 0 && firstCell && !signal?.aborted) {
        await focusBoard(
            focusDelayMs,
            `Preparing to enter Daily Challenge cells (${(focusDelayMs / 1000).toFixed(1)}s)...`,
            signal,
            { boardRect, targetCell: firstCell }
        );
    }

    async function isBoardStillActive() {
        await assertGameWindowOpen(calibration);
        let snap = await captureScreenBuffer();
        let board = await isBoardVisible(snap, boardRect);
        if (board.visible) return true;

        // Re-check once to avoid stopping on a brief column/row flash
        await sleep(250, signal);
        if (signal?.aborted) return true;
        snap = await captureScreenBuffer();
        board = await isBoardVisible(snap, boardRect);
        return board.visible;
    }

    let cellsSinceCheck = 0;
    const isFallback = groups.length === 1 && groups[0].label === "ALL";
    const effectiveCheckEvery = isFallback
        ? Math.min(Math.max(4, safetyCheckEvery || 6), 6)
        : Math.max(0, safetyCheckEvery || 0);

    for (let gi = 0; gi < groups.length; gi++) {
        if (signal?.aborted) break;
        const group = groups[gi];

        for (let ci = 0; ci < group.cells.length; ci++) {
            if (signal?.aborted) break;
            const cell = group.cells[ci];

            // Record before typing so any dropped click is still checked by repair
            enteredQueue.push(cell);
            await typeDigitAtCell(cell.row, cell.col, cell.digit, {
                ...delays,
                boardRect,
                signal
            });
            cellsSinceCheck++;

            const isLastCellInGroup = ci === group.cells.length - 1;
            if (
                effectiveCheckEvery > 0 &&
                cellsSinceCheck >= effectiveCheckEvery &&
                !(gi === groups.length - 1 && isLastCellInGroup)
            ) {
                cellsSinceCheck = 0;
                const active = await isBoardStillActive();
                if (!active) {
                    completedEarly = true;
                    break;
                }
            }
        }

        if (signal?.aborted || completedEarly) break;
        enteredLabels.push(group.label);

        // Between target groups, confirm the puzzle hasn't already completed
        // (protects against misreading target higher than the real requirement)
        if (gi < groups.length - 1) {
            await sleep(150, signal);
            if (signal?.aborted) break;
            const active = await isBoardStillActive();
            if (!active) {
                completedEarly = true;
                break;
            }
            cellsSinceCheck = 0;
        }
    }

    return {
        enteredQueue,
        enteredLabels,
        completedEarly,
        aborted: Boolean(signal?.aborted)
    };
}

// ---------- DAILY COMPLETION SCREEN ("Play" WITH ICON OR "Done"-ONLY) ----------

function isBannerIncompleteRed(r, g, b) {
    if (r < 135 || r - g < 75 || r - b < 70) return false;
    const { h, s } = rgbToHslLocal(r, g, b);
    return s >= 0.42 && (h <= 12 || h >= 345);
}

function matchBannerWithPlayAndDone(banners, orangeButtons, blueButtons, action) {
    let best = null;
    let bestScore = -1;

    for (const playBtn of orangeButtons) {
        const matchingDone = blueButtons.find(
            d =>
                d.centerX < playBtn.centerX &&
                d.right <= playBtn.left + 40 &&
                playBtn.left - d.right <= Math.max(70, playBtn.width * 0.85) &&
                Math.abs(d.centerY - playBtn.centerY) <= Math.max(26, playBtn.height * 0.85)
        ) || null;

        for (const banner of banners) {
            const verticalGap = playBtn.top - banner.bottom;
            if (verticalGap < Math.max(12, banner.height * 0.4) || verticalGap > banner.height * 16) {
                continue;
            }
            if (playBtn.width > banner.width * 0.92) continue;

            const cardCenterX = matchingDone
                ? (matchingDone.centerX + playBtn.centerX) / 2
                : playBtn.centerX - playBtn.width * 0.3;

            if (Math.abs(banner.centerX - cardCenterX) > banner.width * 0.55) {
                continue;
            }

            const score = banner.area + playBtn.area + (matchingDone ? matchingDone.area * 2 : 0);
            if (score > bestScore) {
                bestScore = score;
                best = {
                    visible: true,
                    action,
                    failed: action === "retry_failed",
                    banner,
                    done: matchingDone,
                    doneButton: matchingDone,
                    actionButton: playBtn,
                    playAgain: playBtn
                };
            }
        }
    }

    return best;
}

function getDailySearchRegion(imgW, imgH, calibration, dailyCal, boardRect = null) {
    const rects = [calibration?.windowRect, boardRect, dailyCal?.menuFrameRect].filter(Boolean);
    if (rects.length === 0) {
        return { left: 0, top: 0, width: imgW, height: imgH };
    }

    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;

    for (const r of rects) {
        left = Math.min(left, r.left - 40);
        top = Math.min(top, r.top - 80);
        right = Math.max(right, r.left + r.width + 60);
        bottom = Math.max(bottom, rectBottom(r) + 80);
    }

    return clampRect(
        { left, top, width: right - left, height: bottom - top },
        imgW,
        imgH
    );
}

async function detectDailyCompletionScreen(screenBuffer, calibration, dailyCal = null, boardRect = null) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const searchRect = getDailySearchRegion(imgW, imgH, calibration, dailyCal, boardRect);
    const { data, info, rect } = await extractRawRegion(screenBuffer, searchRect);
    const { width, height, channels } = info;

    const isBannerCandidate = c =>
        c.width >= 180 &&
        c.height >= 20 &&
        c.aspect >= 3.2 &&
        c.aspect <= 12.0 &&
        c.fillRatio >= 0.18;

    const isBannerOrange = (r, g, b) =>
        !isBannerIncompleteRed(r, g, b) &&
        (isPlayOrange(r, g, b) ||
            (r >= 185 && g >= 50 && g <= 175 && b <= 85 && r - b >= 105 && r - g >= 25));

    const bannerMergeOpts = {
        maxGapX: 110,
        maxCenterYDiff: 26,
        minVerticalOverlap: 2
    };

    const rawRedBanners = findComponents(
        data, width, height, channels, rect.left, rect.top,
        isBannerIncompleteRed,
        c => c.area >= 40 && c.height >= 10
    );
    const redBanners = mergeHorizontalFragments(rawRedBanners, bannerMergeOpts)
        .filter(isBannerCandidate);

    const rawOrangeBanners = findComponents(
        data, width, height, channels, rect.left, rect.top,
        isBannerOrange,
        c => c.area >= 40 && c.height >= 10
    );
    const mergedOrangeBanners = mergeHorizontalFragments(rawOrangeBanners, bannerMergeOpts);
    const orangeBanners = mergedOrangeBanners.filter(isBannerCandidate);

    const rawBlueBanners = findComponents(
        data, width, height, channels, rect.left, rect.top,
        isBannerBlue,
        c => c.area >= 40 && c.height >= 10
    );
    const blueBanners = mergeHorizontalFragments(rawBlueBanners, bannerMergeOpts)
        .filter(isBannerCandidate);

    const completeBanners = [...orangeBanners, ...blueBanners];

    if (redBanners.length === 0 && completeBanners.length === 0) {
        const topOrange = mergedOrangeBanners
            .slice(0, 2)
            .map(c => `${c.width}x${c.height} asp=${c.aspect.toFixed(1)} fill=${c.fillRatio.toFixed(2)}`)
            .join(", ");
        const diag = topOrange
            ? ` (raw red: ${rawRedBanners.length}, raw orange: ${rawOrangeBanners.length}, top merged: [${topOrange}])`
            : ` (raw red: ${rawRedBanners.length}, raw orange: ${rawOrangeBanners.length}, raw blue: ${rawBlueBanners.length})`;
        return {
            visible: false,
            action: "none",
            reason: `Completion/failure banner not detected.${diag}`
        };
    }

    const rawOrange = findComponents(
        data, width, height, channels, rect.left, rect.top,
        isPlayOrange,
        c => c.area >= 50 && c.height >= 10
    );
    const orangeButtons = mergeHorizontalFragments(rawOrange, {
        maxGapX: 110,
        maxCenterYDiff: 24,
        minVerticalOverlap: 2
    }).filter(
        c =>
            c.width >= 60 &&
            c.width <= 280 &&
            c.height >= 18 &&
            c.height <= 95 &&
            c.aspect >= 1.2 &&
            c.aspect <= 4.8 &&
            c.fillRatio >= 0.18
    );

    const rawBlue = findComponents(
        data, width, height, channels, rect.left, rect.top,
        isDoneBlue,
        c => c.area >= 50 && c.height >= 10
    );
    const blueButtons = mergeHorizontalFragments(rawBlue, {
        maxGapX: 55,
        maxCenterYDiff: 20,
        minVerticalOverlap: 2
    }).filter(
        c =>
            c.width >= 60 &&
            c.width <= 280 &&
            c.height >= 18 &&
            c.height <= 95 &&
            c.aspect >= 1.2 &&
            c.aspect <= 4.8 &&
            c.fillRatio >= 0.20
    );

    // Priority 0: Red "Challenge Incomplete" banner + orange retry "Play" button
    const bestRetry = matchBannerWithPlayAndDone(
        redBanners,
        orangeButtons,
        blueButtons,
        "retry_failed"
    );
    if (bestRetry) return bestRetry;

    // Priority 1: Complete banner + orange "Play" (next daily challenge) button
    const bestPlay = matchBannerWithPlayAndDone(
        completeBanners,
        orangeButtons,
        blueButtons,
        "play_next"
    );
    if (bestPlay) return bestPlay;

    // Priority 2: Complete banner + blue "Done" button only (end of day / month)
    let bestDone = null;
    let bestDoneScore = -1;

    for (const doneBtn of blueButtons) {
        for (const banner of completeBanners) {
            const verticalGap = doneBtn.top - banner.bottom;
            if (verticalGap < Math.max(12, banner.height * 0.4) || verticalGap > banner.height * 16) {
                continue;
            }
            if (Math.abs(doneBtn.centerX - banner.centerX) > banner.width * 0.45) {
                continue;
            }

            const score = banner.area + doneBtn.area;
            if (score > bestDoneScore) {
                bestDoneScore = score;
                bestDone = {
                    visible: true,
                    action: "done_only",
                    failed: false,
                    banner,
                    done: doneBtn,
                    doneButton: doneBtn,
                    actionButton: doneBtn,
                    playAgain: null
                };
            }
        }
    }

    if (bestDone) return bestDone;

    return {
        visible: false,
        action: "none",
        reason:
            `Banner found (${redBanners.length} red, ${orangeBanners.length} orange, ${blueBanners.length} blue), ` +
            `but Play/Done buttons did not match (playBtns=${orangeButtons.length}, doneBtns=${blueButtons.length}).`
    };
}

// ---------- SHARED FLOW HELPERS ----------

function getSkipClickPoint(calibration, boardRect, actionButton = null) {
    const override = calibration?.animationSkipPoint;
    if (override && Number.isFinite(override.x) && Number.isFinite(override.y)) {
        return { x: Math.round(override.x), y: Math.round(override.y) };
    }

    const x = Math.round(boardRect.left + boardRect.width / 2);
    let y = Math.round(boardRect.top + boardRect.height / 2);

    const buttonsTop = Math.min(
        actionButton?.top ?? Infinity,
        calibration?.playAgain?.top ?? Infinity,
        calibration?.done?.top ?? Infinity
    );
    if (Number.isFinite(buttonsTop)) {
        y = Math.min(y, Math.round(buttonsTop - 50));
    }

    const bottom = rectBottom(boardRect);
    y = Math.max(boardRect.top + 20, Math.min(bottom - 20, y));
    return { x, y };
}

async function clickToSkipDailyAnimation({
    calibration,
    boardRect,
    actionButton = null,
    initialDelayMs = 0,
    clicks = 1,
    clickGapMs = 250,
    afterDelayMs = 0,
    label = "animation",
    signal = null
}) {
    if (clicks <= 0 || signal?.aborted) return;

    if (initialDelayMs > 0) {
        await sleep(initialDelayMs, signal);
        if (signal?.aborted) return;
    }

    await assertGameWindowOpen(calibration);
    if (signal?.aborted) return;

    const { x, y } = getSkipClickPoint(calibration, boardRect, actionButton);
    console.log(`Skipping ${label} (${clicks} click(s) at ${x}, ${y})...`);

    for (let i = 0; i < clicks; i++) {
        if (signal?.aborted) return;
        await clickScreenPoint(x, y, { moveDelayMs: 30, clickHoldMs: 40, signal });
        if (i < clicks - 1 && clickGapMs > 0) {
            await sleep(clickGapMs, signal);
        }
    }

    if (afterDelayMs > 0) await sleep(afterDelayMs, signal);
}

async function maybeSkipInitialCompletionAnimation({
    calibration,
    dailyCal,
    boardRect,
    returnOnFilledBoard,
    skipInitialAnimation,
    skipAnimations,
    timing,
    signal = null
}) {
    if (!skipAnimations || !skipInitialAnimation || returnOnFilledBoard) {
        return { deferredSkipDone: false, aborted: false };
    }

    const animResult = await waitForTransitionStart({
        calibration,
        dailyCal,
        boardRect,
        timeoutMs: timing.completionAnimStartTimeoutMs ?? 1200,
        pollMs: timing.completionAnimStartPollMs ?? 200,
        signal
    });
    if (animResult.aborted || signal?.aborted) {
        return { deferredSkipDone: false, aborted: true };
    }

    if (animResult.started) {
        await clickToSkipDailyAnimation({
            calibration,
            boardRect,
            initialDelayMs: timing.completionSkipDelayMs ?? 350,
            clicks: timing.completionSkipClicks ?? 3,
            clickGapMs: timing.completionSkipClickGapMs ?? 250,
            afterDelayMs: timing.completionSkipAfterMs ?? 100,
            label: "completion animation",
            signal
        });
        if (signal?.aborted) {
            return { deferredSkipDone: true, aborted: true };
        }
        return { deferredSkipDone: true, aborted: false };
    }

    return { deferredSkipDone: false, aborted: false };
}

function sortMissingByQueueOrder(missingCells, queue) {
    const orderByIndex = new Map();
    if (Array.isArray(queue)) {
        for (let i = 0; i < queue.length; i++) {
            const item = queue[i];
            const index = typeof item === "number" ? item : item?.index;
            if (Number.isInteger(index) && !orderByIndex.has(index)) {
                orderByIndex.set(index, i);
            }
        }
    }

    return [...missingCells].sort((a, b) => {
        const oa = orderByIndex.has(a.index) ? orderByIndex.get(a.index) : Infinity;
        const ob = orderByIndex.has(b.index) ? orderByIndex.get(b.index) : Infinity;
        if (oa !== ob) return oa - ob;
        return a.index - b.index;
    });
}

async function runMissingCellRepair({
    missingCells,
    queue,
    solution,
    calibration,
    dailyCal,
    boardRect,
    repairDelays,
    timing,
    skipAnimations,
    repairNumber,
    maxAttempts,
    signal = null
}) {
    const orderedMissing = sortMissingByQueueOrder(missingCells, queue);
    const list = orderedMissing.map(c => `C${c.col + 1}R${c.row + 1}`).join(", ");
    console.log(`[Daily Repair ${repairNumber}/${maxAttempts}] Missing cell(s): ${list}`);

    await sleep(timing.repairBetweenAttemptsMs ?? 600, signal);
    if (signal?.aborted) return { aborted: true };

    const focused = await focusBoard(
        200,
        "Re-focusing Sudoku window before repair...",
        signal,
        { boardRect, targetCell: orderedMissing[0] }
    );
    if (focused === false || signal?.aborted) return { aborted: true };

    for (const cell of orderedMissing) {
        if (signal?.aborted) return { aborted: true };
        await typeDigitAtCell(cell.row, cell.col, solution[cell.index], {
            ...repairDelays,
            boardRect,
            signal
        });
    }
    if (signal?.aborted) return { aborted: true };

    if (skipAnimations) {
        const animResult = await waitForTransitionStart({
            calibration,
            dailyCal,
            boardRect,
            timeoutMs: timing.repairAnimStartTimeoutMs ?? 3000,
            pollMs: timing.repairAnimStartPollMs ?? 200,
            signal
        });
        if (animResult.aborted || signal?.aborted) return { aborted: true };

        if (animResult.started) {
            await clickToSkipDailyAnimation({
                calibration,
                boardRect,
                initialDelayMs: timing.repairCompletionSkipDelayMs ?? 350,
                clicks: timing.completionSkipClicks ?? 3,
                clickGapMs: timing.completionSkipClickGapMs ?? 250,
                afterDelayMs: timing.completionSkipAfterMs ?? 100,
                label: "completion animation (post-repair)",
                signal
            });
            if (signal?.aborted) return { aborted: true };
        }
    }

    return { aborted: false };
}

function extractQueueIndices(queue) {
    const indices = [];
    const seen = new Set();
    let invalidCount = 0;

    if (!Array.isArray(queue)) {
        return { indices, invalidCount: 0 };
    }

    for (const item of queue) {
        let index = null;
        if (typeof item === "number" && Number.isInteger(item) && item >= 0 && item < 81) {
            index = item;
        } else if (item && typeof item === "object") {
            if (Number.isInteger(item.index) && item.index >= 0 && item.index < 81) {
                index = item.index;
            } else if (
                Number.isInteger(item.row) &&
                Number.isInteger(item.col) &&
                item.row >= 0 &&
                item.row < 9 &&
                item.col >= 0 &&
                item.col < 9
            ) {
                index = item.row * 9 + item.col;
            }
        }

        if (index === null) {
            invalidCount++;
            continue;
        }
        if (!seen.has(index)) {
            seen.add(index);
            indices.push(index);
        }
    }

    return { indices, invalidCount };
}

function formatLowestFilledSummary(lowestFilled) {
    if (!Array.isArray(lowestFilled) || lowestFilled.length === 0) return "none";
    return lowestFilled
        .map(c => `C${c.col + 1}R${c.row + 1}=${(c.inkFraction * 100).toFixed(2)}%`)
        .join(", ");
}

async function waitForTransitionStart({
    calibration,
    dailyCal,
    boardRect,
    timeoutMs = 3000,
    pollMs = 200,
    signal = null
}) {
    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect(calibration);
    const start = Date.now();
    while (Date.now() - start <= timeoutMs) {
        if (signal?.aborted) return { started: false, aborted: true };

        await assertGameWindowOpen(calibration);
        const snap = await captureScreenBuffer();
        const completion = await detectDailyCompletionScreen(snap, calibration, dailyCal, activeBoard);
        if (completion.visible) {
            return { started: false, aborted: false };
        }

        const boardCheck = await isBoardVisible(snap, activeBoard);
        if (!boardCheck.visible) {
            return { started: true, aborted: false };
        }

        await sleep(pollMs, signal);
    }

    return { started: false, aborted: false };
}

async function waitForDailyCompletionOrRepair({
    calibration,
    dailyCal,
    boardRect = null,
    queue = [],
    solution = null,
    returnOnFilledBoard = false,
    skipInitialAnimation = true,
    timing = DEFAULT_TIMING,
    repairDelays = DEFAULT_REPAIR_DELAYS,
    skipAnimations = SKIP_ANIMATIONS,
    signal = null
}) {
    const activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect(calibration);
    const { indices: queueIndices, invalidCount: queueInvalidCount } = extractQueueIndices(queue);
    if (queueInvalidCount > 0) {
        console.warn(
            `  Warning: ignored ${queueInvalidCount} invalid queue entry(s) before cell verification.`
        );
    }

    const canRepair =
        queueIndices.length > 0 &&
        Array.isArray(solution) &&
        solution.length === 81;
    const maxAttempts = canRepair ? Math.max(0, timing.repairMaxAttempts ?? 3) : 0;
    const maxMissing = Math.max(1, timing.repairMaxMissingCells ?? 10);
    const initialRepairWaitMs = Math.max(1000, timing.repairCheckWaitMs ?? 2200);
    const completionTimeoutMs = Math.max(5000, timing.completionTimeoutMs ?? 25000);
    const mistakeModalGraceMs = 2500;

    const initialSkip = await maybeSkipInitialCompletionAnimation({
        calibration,
        dailyCal,
        boardRect: activeBoard,
        returnOnFilledBoard,
        skipInitialAnimation,
        skipAnimations,
        timing,
        signal
    });
    if (initialSkip.aborted || signal?.aborted) return null;

    let deferredSkipDone = initialSkip.deferredSkipDone;
    let phaseStart = Date.now();
    let repairsDone = 0;
    let playStreak = 0;
    let retryFailedStreak = 0;
    let doneOnlyStreak = 0;
    let missingStreak = 0;
    let filledBoardStreak = 0;
    let mistakeFirstSeenAt = null;
    let lastMissingKeys = "";
    let lastMissing = [];
    let lastScreen = null;
    let lastReason = "";
    let lastReasonLogAt = 0;

    while (Date.now() - phaseStart <= completionTimeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(calibration);
        lastScreen = await captureScreenBuffer();

        const completion = await detectDailyCompletionScreen(lastScreen, calibration, dailyCal, activeBoard);
        if (completion.visible) {
            missingStreak = 0;
            filledBoardStreak = 0;
            mistakeFirstSeenAt = null;
            lastMissingKeys = "";
            lastMissing = [];

            if (completion.action === "retry_failed") {
                retryFailedStreak++;
                playStreak = 0;
                doneOnlyStreak = 0;
                if (retryFailedStreak >= 2) {
                    return { ...completion, screenBuffer: lastScreen, repairsDone };
                }
            } else if (completion.action === "play_next") {
                playStreak++;
                retryFailedStreak = 0;
                doneOnlyStreak = 0;
                if (playStreak >= 2) {
                    return { ...completion, screenBuffer: lastScreen, repairsDone };
                }
            } else if (completion.action === "done_only") {
                // Require 4 consecutive polls so an animation does not briefly hide the orange Play button.
                doneOnlyStreak++;
                playStreak = 0;
                retryFailedStreak = 0;
                if (doneOnlyStreak >= 4) {
                    return { ...completion, screenBuffer: lastScreen, repairsDone };
                }
            }
        } else {
            playStreak = 0;
            retryFailedStreak = 0;
            doneOnlyStreak = 0;

            const boardCheck = await isBoardVisible(lastScreen, activeBoard);
            if (boardCheck.visible) {
                if (canRepair && Date.now() - phaseStart >= initialRepairWaitMs) {
                    const check = await inspectCells(lastScreen, activeBoard, queueIndices);

                    if (check.mistakes.length > 0) {
                        // Give the "Challenge Incomplete" modal a short window to appear after mistake #3.
                        if (mistakeFirstSeenAt === null) {
                            mistakeFirstSeenAt = Date.now();
                        } else if (Date.now() - mistakeFirstSeenAt >= mistakeModalGraceMs) {
                            const list = check.mistakes
                                .map(c => `C${c.col + 1}R${c.row + 1} (medRGB=${c.medRGB})`)
                                .join(", ");
                            await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
                            throw new Error(
                                `Detected mistake cell(s) on board: ${list}. Stopping instead of waiting for timeout.`
                            );
                        }
                        await sleep(timing.completionPollMs ?? 400, signal);
                        continue;
                    }
                    mistakeFirstSeenAt = null;

                    if (check.empty.length > 0) {
                        filledBoardStreak = 0;
                        const keys = check.empty.map(c => c.index).join(",");
                        if (keys === lastMissingKeys) {
                            missingStreak++;
                        } else {
                            missingStreak = 1;
                            lastMissingKeys = keys;
                            lastMissing = check.empty;
                        }

                        if (missingStreak >= 2 && repairsDone < maxAttempts) {
                            if (lastMissing.length > maxMissing) {
                                await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
                                throw new Error(
                                    `Detected ${lastMissing.length} seemingly empty cells (cap: ${maxMissing}). Aborting repair.`
                                );
                            }

                            repairsDone++;
                            const repairResult = await runMissingCellRepair({
                                missingCells: lastMissing,
                                queue,
                                solution,
                                calibration,
                                dailyCal,
                                boardRect: activeBoard,
                                repairDelays,
                                timing,
                                skipAnimations,
                                repairNumber: repairsDone,
                                maxAttempts,
                                signal
                            });
                            if (repairResult.aborted || signal?.aborted) return null;

                            missingStreak = 0;
                            filledBoardStreak = 0;
                            lastMissingKeys = "";
                            lastMissing = [];
                            deferredSkipDone = true;
                            phaseStart = Date.now();
                            continue;
                        }

                        if (missingStreak >= 2 && repairsDone >= maxAttempts) {
                            lastReason =
                                `Board still visible with ${lastMissing.length} empty cell(s) after ${repairsDone}/${maxAttempts} repair attempt(s).`;
                            const now = Date.now();
                            if (now - lastReasonLogAt >= 2000) {
                                console.log(`Waiting for Daily completion: ${lastReason}`);
                                lastReasonLogAt = now;
                            }
                        }
                    } else {
                        missingStreak = 0;
                        lastMissingKeys = "";
                        lastMissing = [];

                        if (returnOnFilledBoard) {
                            filledBoardStreak++;
                            if (filledBoardStreak >= 3) {
                                return {
                                    visible: false,
                                    action: "need_more_cells",
                                    screenBuffer: lastScreen,
                                    repairsDone
                                };
                            }
                        } else {
                            const checked = check.checkedCount ?? queueIndices.length;
                            const invalid = check.invalidCount ?? 0;
                            const lowestNote = formatLowestFilledSummary(check.lowestFilled);
                            lastReason =
                                `Board still visible; inspectCells checked ${checked}/${queueIndices.length} queued cell(s) ` +
                                `(invalid=${invalid}), 0 empty [lowest: ${lowestNote}].`;
                            const now = Date.now();
                            if (Date.now() - phaseStart >= initialRepairWaitMs + 3000 && now - lastReasonLogAt >= 2000) {
                                console.log(`Waiting for Daily completion: ${lastReason}`);
                                lastReasonLogAt = now;
                            }
                        }
                    }
                } else {
                    lastReason = "Board still visible (waiting for completion or cell verification).";
                    const now = Date.now();
                    if (Date.now() - phaseStart >= initialRepairWaitMs + 3000 && now - lastReasonLogAt >= 2000) {
                        console.log(`Waiting for Daily completion: ${lastReason}`);
                        lastReasonLogAt = now;
                    }
                }
            } else {
                missingStreak = 0;
                filledBoardStreak = 0;
                mistakeFirstSeenAt = null;
                lastMissingKeys = "";
                lastMissing = [];

                // Handles delayed victory animations that start after the initial 1s check.
                if (skipAnimations && !deferredSkipDone) {
                    deferredSkipDone = true;
                    await clickToSkipDailyAnimation({
                        calibration,
                        boardRect: activeBoard,
                        initialDelayMs: 0,
                        clicks: timing.completionSkipClicks ?? 3,
                        clickGapMs: timing.completionSkipClickGapMs ?? 250,
                        afterDelayMs: timing.completionSkipAfterMs ?? 100,
                        label: "completion animation",
                        signal
                    });
                    continue;
                }

                const reason = completion.reason || "Waiting for Daily completion screen.";
                const now = Date.now();
                if (reason !== lastReason || now - lastReasonLogAt >= 2000) {
                    console.log(`Waiting for Daily completion: ${reason}`);
                    lastReason = reason;
                    lastReasonLogAt = now;
                }
            }
        }

        await sleep(timing.completionPollMs ?? 400, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }
    throw new Error(
        `Timed out waiting for Daily Challenge completion screen (last reason: ${lastReason || "none"}).`
    );
}

async function waitForBoardOrDailyMenu({
    calibration,
    dailyCal,
    boardRect = null,
    prevFingerprint = null,
    requireBoard = false,
    menuConfirmAfterMs = 2500,
    retryAfterMs = 4000,
    autoRelocateAfterMs = 1500,
    onMenuStillVisible = null,
    timeoutMs = 15000,
    pollMs = 350,
    signal = null
}) {
    let activeCal = calibration;
    let activeBoard = isValidRect(boardRect) ? boardRect : resolveBoardRect(activeCal);
    let activePrevFp = prevFingerprint;
    const start = Date.now();
    let boardStreak = 0;
    let menuStreak = 0;
    let unknownStreak = 0;
    let lastRelocateAttemptAt = start;
    let retried = false;
    let lastScreen = null;
    let lastDiagLogAt = 0;

    while (Date.now() - start <= timeoutMs) {
        if (signal?.aborted) return null;

        await assertGameWindowOpen(activeCal);
        lastScreen = await captureScreenBuffer();

        // Check Daily Challenge menu first (wide yellow-orange card + tabs)
        const menu = await detectDailyMenuFrame(lastScreen);
        if (menu) {
            menuStreak++;
            boardStreak = 0;
            unknownStreak = 0;

            const elapsed = Date.now() - start;
            if (requireBoard) {
                if (!retried && onMenuStillVisible && elapsed >= retryAfterMs) {
                    retried = true;
                    menuStreak = 0;
                    const didRetry = await onMenuStillVisible();
                    if (didRetry) continue;
                }

                const now = Date.now();
                if (now - lastDiagLogAt >= 2000) {
                    lastDiagLogAt = now;
                    console.log("  Waiting for puzzle board to replace Daily Challenge menu...");
                }
            } else if (menuStreak >= 2 && elapsed >= menuConfirmAfterMs) {
                return {
                    next: "menu",
                    screenBuffer: lastScreen,
                    menu,
                    calibration: activeCal,
                    boardRect: activeBoard
                };
            }
        } else {
            menuStreak = 0;
            const board = await isBoardVisible(lastScreen, activeBoard);
            if (board.visible) {
                unknownStreak = 0;
                const fp = await computeBoardFingerprint(lastScreen, activeBoard);
                const diff = activePrevFp ? boardDifference(activePrevFp, fp) : Infinity;

                if (diff >= SAME_BOARD_MAX_DIFF) {
                    boardStreak++;
                    if (boardStreak >= 2) {
                        return {
                            next: "board",
                            screenBuffer: lastScreen,
                            fingerprint: fp,
                            diff,
                            calibration: activeCal,
                            boardRect: activeBoard
                        };
                    }
                } else {
                    boardStreak = 0;
                }
            } else {
                boardStreak = 0;
                unknownStreak++;

                if (
                    unknownStreak >= 2 &&
                    Date.now() - lastRelocateAttemptAt >= autoRelocateAfterMs
                ) {
                    lastRelocateAttemptAt = Date.now();
                    const ensured = await ensureActiveBoardRect(
                        lastScreen,
                        activeCal,
                        activeBoard,
                        { persist: true, label: "Daily Challenge launch" }
                    );
                    if (ensured.found && ensured.shifted) {
                        activeCal = ensured.calibration;
                        activeBoard = ensured.boardRect;
                        activePrevFp = null;
                        unknownStreak = 0;
                        continue;
                    }
                    lastRelocateAttemptAt = Date.now() + 1000;
                }
            }
        }

        await sleep(pollMs, signal);
    }

    if (lastScreen) {
        await saveDebugScreenshot(lastScreen, DEBUG_UNEXPECTED_FILE);
    }
    throw new Error(
        requireBoard
            ? `Timed out after ${timeoutMs} ms waiting for puzzle board to launch from Daily Challenge menu.`
            : `Timed out after ${timeoutMs} ms waiting for next board or Daily Challenge menu.`
    );
}

module.exports = {
    DAILY_CALIBRATION_FILE,
    DEBUG_DAILY_MODE_FILE,
    DEBUG_DAILY_REQ_FILE,
    DEFAULT_DAILY_TIMING,
    DEFAULT_MODE_THRESHOLDS,
    DEFAULT_REPAIR_DELAYS,
    BASE_CALENDAR_ROWS,
    loadDailyCalibration,
    saveDailyCalibration,
    rectCenter,
    getMenuFocusPoint,
    detectDailyMenuFrame,
    detectActiveTab,
    detectCalendarGridRect,
    detectDayPanelRects,
    getCalendarLayout,
    resolveCalendarGridRect,
    getCalendarDayRect,
    scanCalendarIncompleteDays,
    scanDayPanels,
    detectActiveBoardMode,
    detectDailyRequirement,
    buildTargetedEntryPlan,
    enterTargetedSolution,
    detectDailyCompletionScreen,
    clickToSkipDailyAnimation,
    waitForDailyCompletionOrRepair,
    waitForBoardOrDailyMenu
};