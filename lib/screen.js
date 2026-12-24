const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const screenshot = require("screenshot-desktop");
const sharp = require("sharp");
const { BOARD } = require("../config");
const { CALIBRATION_FILE } = require("./paths");

const DEFAULT_TIMING = {
    afterBrowserCloseMs: 700,
    afterLastDigitWaitMs: 800,
    completionPollMs: 400,
    completionTimeoutMs: 15000,
    afterCompletionSettleMs: 900,
    newBoardPollMs: 350,
    newBoardTimeoutMs: 15000,
    afterNewBoardSettleMs: 800,
    betweenGamesDelayMs: 500,
    safetyCheckEveryCells: 8,
    farmDelayMs: null,
    postCloseBoardPollMs: 300,
    postCloseBoardTimeoutMs: 8000,
    repairCheckWaitMs: 2200,
    repairMaxAttempts: 3,
    repairMaxMissingCells: 10,
    repairBetweenAttemptsMs: 600,
    repairAnimStartWaitMs: 250,
    repairAnimStartPollMs: 200,
    repairAnimStartTimeoutMs: 3000,
    repairCompletionSkipDelayMs: 350,
    repairSkipRetryGapMs: 1200,
    repairSkipMaxRetryClicks: 3,
    completionSkipInitialDelayMs: 450,
    completionSkipClicks: 3,
    completionSkipClickGapMs: 250,
    completionSkipAfterMs: 200,
    playAgainSkipDelayMs: 350,
    playAgainSkipClicks: 1,
    playAgainSkipClickGapMs: 250
};

const SAME_BOARD_MAX_DIFF = 0.8;

function loadCalibration({ required = false } = {}) {
    if (!fs.existsSync(CALIBRATION_FILE)) {
        if (required) {
            throw new Error(
                "No calibration.json found. Run `node calibrate.js` first " +
                "before farming multiple consecutive puzzles."
            );
        }
        return null;
    }

    const raw = JSON.parse(fs.readFileSync(CALIBRATION_FILE, "utf8"));
    return {
        windowTitle: raw.windowTitle || "Microsoft Sudoku",
        windowCheckEnabled: raw.windowCheckEnabled !== false,
        windowRect: raw.windowRect || null,
        boardRect: raw.boardRect || { ...BOARD },
        banner: raw.banner || null,
        done: raw.done || null,
        playAgain: raw.playAgain || null,
        animationSkipPoint: raw.animationSkipPoint || null,
        baselines: raw.baselines || {},
        timing: {
            ...DEFAULT_TIMING,
            ...(raw.timing || {})
        },
        calibratedAt: raw.calibratedAt || null
    };
}

function saveCalibration(data) {
    fs.writeFileSync(
        CALIBRATION_FILE,
        JSON.stringify(data, null, 2),
        "utf8"
    );
}

async function captureScreenBuffer() {
    return screenshot({ format: "png" });
}

async function saveDebugScreenshot(screenBuffer, filePath) {
    fs.writeFileSync(filePath, screenBuffer);
    console.log("Saved debug screenshot:", filePath);
}

async function getImageSize(screenBuffer) {
    const meta = await sharp(screenBuffer).metadata();
    return { width: meta.width, height: meta.height };
}

function clampRect(rect, imgWidth, imgHeight) {
    const left = Math.max(0, Math.min(imgWidth - 1, Math.round(rect.left)));
    const top = Math.max(0, Math.min(imgHeight - 1, Math.round(rect.top)));
    const right = Math.max(
        left + 1,
        Math.min(imgWidth, Math.round(rect.left + rect.width))
    );
    const bottom = Math.max(
        top + 1,
        Math.min(imgHeight, Math.round(rect.top + rect.height))
    );

    return {
        left,
        top,
        width: right - left,
        height: bottom - top
    };
}

function padRect(rect, padX, padY, imgWidth, imgHeight) {
    return clampRect(
        {
            left: rect.left - padX,
            top: rect.top - padY,
            width: rect.width + padX * 2,
            height: rect.height + padY * 2
        },
        imgWidth,
        imgHeight
    );
}

async function extractRawRegion(screenBuffer, region, { greyscale = false } = {}) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const rect = clampRect(region, imgW, imgH);

    let pipeline = sharp(screenBuffer).extract(rect).removeAlpha();
    if (greyscale) {
        pipeline = pipeline.greyscale();
    }

    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    return { data, info, rect, imgWidth: imgW, imgHeight: imgH };
}

// ---------- WINDOW / PROCESS CHECK ----------

function isGameWindowOpen(windowTitle = "Microsoft Sudoku") {
    return new Promise(resolve => {
        if (process.platform !== "win32") {
            resolve({ open: true, skipped: true });
            return;
        }

        execFile(
            "tasklist",
            ["/V", "/FI", `WINDOWTITLE eq ${windowTitle}`, "/FO", "CSV", "/NH"],
            { timeout: 3000, windowsHide: true },
            (error, stdout) => {
                if (error) {
                    // Fall back to visual checks if tasklist itself cannot run
                    resolve({ open: true, warning: error.message });
                    return;
                }

                const text = String(stdout || "").trim();
                if (!text || /^INFO:/i.test(text) || /no tasks are running/i.test(text)) {
                    resolve({
                        open: false,
                        reason: `No open window titled "${windowTitle}" was found.`
                    });
                    return;
                }

                resolve({
                    open: text.includes('","'),
                    raw: text
                });
            }
        );
    });
}

async function assertGameWindowOpen(calibration) {
    if (calibration && calibration.windowCheckEnabled === false) return;

    const title = calibration?.windowTitle || "Microsoft Sudoku";
    const status = await isGameWindowOpen(title);

    if (!status.open) {
        throw new Error(
            status.reason ||
            `Game window "${title}" appears to be closed. Stopping safely.`
        );
    }
}

// ---------- COLOR PREDICATES (COMPLETION SCREEN) ----------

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

function isPlayAgainOrange(r, g, b) {
    return (
        r >= 195 &&
        g >= 80 &&
        g <= 225 &&
        b <= 95 &&
        r - b >= 110 &&
        r - g >= 20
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

function findComponents(data, width, height, channels, offsetLeft, offsetTop, predicate, filter) {
    const total = width * height;
    const mask = new Uint8Array(total);

    for (let i = 0; i < total; i++) {
        const o = i * channels;
        if (predicate(data[o], data[o + 1], data[o + 2])) {
            mask[i] = 1;
        }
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
        const fillRatio = area / (boxW * boxH);
        const aspect = boxW / boxH;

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
            fillRatio,
            aspect
        };

        if (!filter || filter(comp)) {
            results.push(comp);
        }
    }

    results.sort((a, b) => b.area - a.area);
    return results;
}

function mergeHorizontalFragments(components, { maxGapX = 50, maxCenterYDiff = 18 } = {}) {
    if (!components.length) return [];

    const sorted = [...components].sort((a, b) => a.left - b.left || a.top - b.top);
    const merged = [];

    for (const comp of sorted) {
        let joined = false;

        for (let i = 0; i < merged.length; i++) {
            const cur = merged[i];
            const horizontalGap = Math.max(0, comp.left - cur.right, cur.left - comp.right);
            const verticalOverlap =
                Math.min(cur.bottom, comp.bottom) - Math.max(cur.top, comp.top);
            const centerYDiff = Math.abs(cur.centerY - comp.centerY);

            if (
                horizontalGap <= maxGapX &&
                centerYDiff <= maxCenterYDiff &&
                verticalOverlap >= 0
            ) {
                const left = Math.min(cur.left, comp.left);
                const top = Math.min(cur.top, comp.top);
                const right = Math.max(cur.right, comp.right);
                const bottom = Math.max(cur.bottom, comp.bottom);
                const width = right - left;
                const height = bottom - top;
                const area = cur.area + comp.area;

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
                joined = true;
                break;
            }
        }

        if (!joined) {
            merged.push({ ...comp });
        }
    }

    // Second pass in case a middle fragment bridged two earlier pieces
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 0; i < merged.length && !changed; i++) {
            for (let j = i + 1; j < merged.length; j++) {
                const a = merged[i];
                const b = merged[j];
                const horizontalGap = Math.max(0, b.left - a.right, a.left - b.right);
                const verticalOverlap =
                    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                const centerYDiff = Math.abs(a.centerY - b.centerY);

                if (
                    horizontalGap <= maxGapX &&
                    centerYDiff <= maxCenterYDiff &&
                    verticalOverlap >= 0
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

async function measureBoxMatch(
    screenBuffer,
    targetRect,
    predicate,
    { insetFraction = 0.06, bands = 4 } = {}
) {
    const { data, info } = await extractRawRegion(screenBuffer, targetRect);
    const { width, height, channels } = info;

    const xStart = Math.floor(width * insetFraction);
    const xEnd = Math.max(xStart + 1, Math.ceil(width * (1 - insetFraction)));
    const yStart = Math.floor(height * insetFraction);
    const yEnd = Math.max(yStart + 1, Math.ceil(height * (1 - insetFraction)));

    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);
    const bandHits = new Uint32Array(bands);
    const bandTotals = new Uint32Array(bands);
    const spanW = xEnd - xStart;

    let total = 0;
    let hits = 0;

    for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
            const o = (y * width + x) * channels;
            const r = data[o];
            const g = data[o + 1];
            const b = data[o + 2];

            histR[r]++;
            histG[g]++;
            histB[b]++;
            total++;

            const band = Math.min(bands - 1, Math.floor(((x - xStart) / spanW) * bands));
            bandTotals[band]++;

            if (predicate(r, g, b)) {
                hits++;
                bandHits[band]++;
            }
        }
    }

    const medR = total > 0 ? medianFromHistogram(histR, total) : 0;
    const medG = total > 0 ? medianFromHistogram(histG, total) : 0;
    const medB = total > 0 ? medianFromHistogram(histB, total) : 0;

    let coveredBands = 0;
    for (let b = 0; b < bands; b++) {
        if (bandTotals[b] > 0 && bandHits[b] / bandTotals[b] >= 0.12) {
            coveredBands++;
        }
    }

    return {
        coverage: total > 0 ? hits / total : 0,
        coveredBands,
        bands,
        medRGB: `${medR},${medG},${medB}`
    };
}

function makeBoxComponent(rect) {
    return {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
        centerX: Math.round(rect.left + rect.width / 2),
        centerY: Math.round(rect.top + rect.height / 2),
        fromBoxFallback: true
    };
}

async function findCompletionElementsInScreen(
    screenBuffer,
    searchRegion,
    calibration = null
) {
    const { data, info, rect } = await extractRawRegion(screenBuffer, searchRegion);
    const { width, height, channels } = info;

    const minBannerW = calibration?.banner?.width
        ? Math.max(90, Math.round(calibration.banner.width * 0.45))
        : Math.max(110, Math.round(width * 0.15));
    const bannerGapX = Math.min(
        85,
        Math.max(45, Math.round((calibration?.banner?.width || minBannerW) * 0.25))
    );

    const rawBanners = findComponents(
        data,
        width,
        height,
        channels,
        rect.left,
        rect.top,
        isBannerBlue,
        c => c.area >= 40 && c.height >= 8
    );
    const banners = mergeHorizontalFragments(rawBanners, {
        maxGapX: bannerGapX,
        maxCenterYDiff: 22
    }).filter(
        c =>
            c.width >= minBannerW &&
            c.height >= 12 &&
            c.aspect >= 2.5 &&
            c.fillRatio >= 0.22
    );

    const rawOrange = findComponents(
        data,
        width,
        height,
        channels,
        rect.left,
        rect.top,
        isPlayAgainOrange,
        c => c.area >= 35 && c.height >= 8
    );
    const orangeButtons = mergeHorizontalFragments(rawOrange, {
        maxGapX: 45,
        maxCenterYDiff: 18
    }).filter(
        c =>
            c.width >= 45 &&
            c.height >= 14 &&
            c.aspect >= 1.3 &&
            c.aspect <= 6.8 &&
            c.fillRatio >= 0.22
    );

    const rawBlue = findComponents(
        data,
        width,
        height,
        channels,
        rect.left,
        rect.top,
        isDoneBlue,
        c => c.area >= 35 && c.height >= 8
    );
    const blueButtons = mergeHorizontalFragments(rawBlue, {
        maxGapX: 45,
        maxCenterYDiff: 18
    }).filter(
        c =>
            c.width >= 45 &&
            c.height >= 14 &&
            c.aspect >= 1.3 &&
            c.aspect <= 6.8 &&
            c.fillRatio >= 0.22
    );

    let best = null;
    let bestScore = -1;

    for (const playAgain of orangeButtons) {
        const matchingDone = blueButtons.find(
            done =>
                done.centerX < playAgain.centerX &&
                done.right <= playAgain.left + 35 &&
                playAgain.left - done.right <= Math.max(60, playAgain.width * 0.75) &&
                Math.abs(done.centerY - playAgain.centerY) <=
                    Math.max(24, playAgain.height * 0.85)
        ) || null;

        for (const banner of banners) {
            const verticalGap = playAgain.top - banner.bottom;
            if (
                verticalGap < Math.max(10, banner.height * 0.5) ||
                verticalGap > banner.height * 16
            ) {
                continue;
            }

            if (playAgain.width > banner.width * 0.85) continue;

            const cardCenterX = matchingDone
                ? (matchingDone.centerX + playAgain.centerX) / 2
                : playAgain.centerX - playAgain.width * 0.55;

            if (Math.abs(banner.centerX - cardCenterX) > banner.width * 0.45) {
                continue;
            }

            const score =
                banner.area +
                playAgain.area +
                (matchingDone ? matchingDone.area * 2 : 0);

            if (score > bestScore) {
                bestScore = score;
                best = {
                    banner,
                    done: matchingDone,
                    playAgain,
                    searchRect: rect
                };
            }
        }
    }

    return best;
}

async function detectCompletionScreen(screenBuffer, calibration) {
    if (!calibration?.banner || !calibration?.playAgain) {
        return { visible: false, reason: "Missing completion calibration." };
    }

    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const padX = 80;
    const padY = 140;

    let failReason = null;
    let usedBoxFallback = false;

    // 1. Play Again button (fragment-merged, then box-coverage fallback)
    const playSearch = padRect(calibration.playAgain, padX, padY, imgW, imgH);
    const playRaw = await extractRawRegion(screenBuffer, playSearch);
    const rawPlayFrags = findComponents(
        playRaw.data,
        playRaw.info.width,
        playRaw.info.height,
        playRaw.info.channels,
        playRaw.rect.left,
        playRaw.rect.top,
        isPlayAgainOrange,
        c => c.area >= 35 && c.height >= 8
    );
    const playCandidates = mergeHorizontalFragments(rawPlayFrags, {
        maxGapX: Math.max(40, Math.round(calibration.playAgain.width * 0.4)),
        maxCenterYDiff: Math.max(16, Math.round(calibration.playAgain.height * 0.6))
    }).filter(
        c =>
            c.width >= calibration.playAgain.width * 0.42 &&
            c.height >= calibration.playAgain.height * 0.35 &&
            c.aspect >= 1.2 &&
            c.aspect <= 7.0 &&
            c.fillRatio >= 0.22
    );

    let playAgain = playCandidates[0] || null;
    if (!playAgain) {
        const playBox = await measureBoxMatch(
            screenBuffer,
            calibration.playAgain,
            isPlayAgainOrange
        );
        if (playBox.coverage >= 0.22 && playBox.coveredBands >= 2) {
            playAgain = makeBoxComponent(calibration.playAgain);
            usedBoxFallback = true;
        } else {
            failReason =
                "Play Again button not detected " +
                `(boxOrange=${(playBox.coverage * 100).toFixed(1)}%, ` +
                `bands=${playBox.coveredBands}/${playBox.bands}, ` +
                `medRGB=${playBox.medRGB}).`;
        }
    }

    // 2. Congratulations! banner (filter strictly above Play Again BEFORE merging)
    let banner = null;
    if (!failReason) {
        const bannerSearch = padRect(calibration.banner, padX, padY, imgW, imgH);
        const bannerRaw = await extractRawRegion(screenBuffer, bannerSearch);
        const minBannerFill = Math.max(
            0.18,
            (calibration.baselines?.bannerFillRatio || 0.7) * 0.3
        );
        const bannerMergeOpts = {
            maxGapX: Math.min(85, Math.max(45, Math.round(calibration.banner.width * 0.25))),
            maxCenterYDiff: Math.max(18, Math.round(calibration.banner.height * 0.6))
        };

        const allRawBannerFrags = findComponents(
            bannerRaw.data,
            bannerRaw.info.width,
            bannerRaw.info.height,
            bannerRaw.info.channels,
            bannerRaw.rect.left,
            bannerRaw.rect.top,
            isBannerBlue,
            c => c.area >= 40 && c.height >= 8
        );
        const abovePlayBannerFrags = allRawBannerFrags.filter(
            c => c.centerY < playAgain.top - 8
        );
        const mergedBanners = mergeHorizontalFragments(abovePlayBannerFrags, bannerMergeOpts);
        const bannerCandidates = mergedBanners.filter(
            c =>
                c.width >= calibration.banner.width * 0.42 &&
                c.height >= calibration.banner.height * 0.35 &&
                c.aspect >= 2.2 &&
                c.fillRatio >= minBannerFill
        );

        banner = bannerCandidates[0] || null;
        if (!banner) {
            const bannerBox = await measureBoxMatch(
                screenBuffer,
                calibration.banner,
                isBannerBlue
            );
            if (bannerBox.coverage >= 0.18 && bannerBox.coveredBands >= 2) {
                banner = makeBoxComponent(calibration.banner);
                usedBoxFallback = true;
            } else {
                const allMergedBanners = mergeHorizontalFragments(
                    allRawBannerFrags,
                    bannerMergeOpts
                );
                const bestRejected = mergedBanners[0] || allMergedBanners[0] || null;
                const rejectedNote = bestRejected
                    ? `best=${bestRejected.width}x${bestRejected.height} ` +
                      `aspect=${bestRejected.aspect.toFixed(1)} ` +
                      `fill=${bestRejected.fillRatio.toFixed(2)} ` +
                      `cy=${bestRejected.centerY} vs playTop=${playAgain.top}`
                    : "best=none";

                failReason =
                    "Completion banner not detected " +
                    `(boxBlue=${(bannerBox.coverage * 100).toFixed(1)}%, ` +
                    `bands=${bannerBox.coveredBands}/${bannerBox.bands}, ` +
                    `medRGB=${bannerBox.medRGB}, ` +
                    `frags=${allRawBannerFrags.length}, ${rejectedNote}).`;
            }
        }
    }

    // 3. Done button directly left of Play Again
    let done = null;
    if (!failReason && calibration.done) {
        const doneSearch = padRect(calibration.done, padX, padY, imgW, imgH);
        const doneRaw = await extractRawRegion(screenBuffer, doneSearch);
        const maxDoneYDiff = Math.max(28, playAgain.height * 0.85);
        const rawDoneFrags = findComponents(
            doneRaw.data,
            doneRaw.info.width,
            doneRaw.info.height,
            doneRaw.info.channels,
            doneRaw.rect.left,
            doneRaw.rect.top,
            isDoneBlue,
            c =>
                c.area >= 35 &&
                c.height >= 8 &&
                c.centerX < playAgain.centerX &&
                Math.abs(c.centerY - playAgain.centerY) <= maxDoneYDiff
        );
        const doneCandidates = mergeHorizontalFragments(rawDoneFrags, {
            maxGapX: Math.max(40, Math.round(calibration.done.width * 0.4)),
            maxCenterYDiff: Math.max(16, Math.round(calibration.done.height * 0.6))
        }).filter(
            c =>
                c.width >= calibration.done.width * 0.42 &&
                c.height >= calibration.done.height * 0.35 &&
                c.aspect >= 1.2 &&
                c.aspect <= 7.0 &&
                c.fillRatio >= 0.2
        );

        done = doneCandidates[0] || null;
        if (!done) {
            const doneBox = await measureBoxMatch(
                screenBuffer,
                calibration.done,
                isDoneBlue
            );
            if (doneBox.coverage >= 0.22 && doneBox.coveredBands >= 2) {
                done = makeBoxComponent(calibration.done);
                usedBoxFallback = true;
            } else {
                failReason =
                    "Done button not detected " +
                    `(boxBlue=${(doneBox.coverage * 100).toFixed(1)}%, ` +
                    `bands=${doneBox.coveredBands}/${doneBox.bands}, ` +
                    `medRGB=${doneBox.medRGB}).`;
            }
        }
    }

    if (!failReason) {
        return {
            visible: true,
            banner,
            done,
            playAgain,
            usedFallback: false,
            usedBoxFallback
        };
    }

    // 4. Structural fallback across the calibrated game window
    const fallbackRegion = calibration.windowRect
        ? padRect(calibration.windowRect, 40, 80, imgW, imgH)
        : { left: 0, top: 0, width: imgW, height: imgH };
    const fallback = await findCompletionElementsInScreen(
        screenBuffer,
        fallbackRegion,
        calibration
    );
    const needsDone = Boolean(calibration.done);

    if (fallback && (!needsDone || fallback.done)) {
        return {
            visible: true,
            banner: fallback.banner,
            done: fallback.done,
            playAgain: fallback.playAgain,
            usedFallback: true,
            usedBoxFallback: false
        };
    }

    return {
        visible: false,
        reason: `${failReason} (window fallback also found no match)`
    };
}

// ---------- ACTIVE BOARD DETECTION & FINGERPRINT ----------

async function isBoardVisible(screenBuffer, boardRect = BOARD) {
    const { data, info } = await extractRawRegion(screenBuffer, boardRect, {
        greyscale: true
    });
    const { width, height } = info;
    const total = width * height;

    // Confirm image is not a flat blank screen
    const samples = [];
    const sampleStep = Math.max(1, Math.floor(total / 1500));
    for (let i = 0; i < total; i += sampleStep) {
        samples.push(data[i]);
    }
    samples.sort((a, b) => a - b);
    const p5 = samples[Math.floor(samples.length * 0.05)];
    const p95 = samples[Math.floor(samples.length * 0.95)];
    const contrast = p95 - p5;

    if (contrast < 18) {
        return { visible: false, verticalLines: 0, horizontalLines: 0, contrast };
    }

    const offset = 6;
    const ridgeThreshold = 10;
    const searchRadius = 8;
    const minLineFraction = 0.45;

    let verticalLines = 0;
    for (let k = 1; k <= 8; k++) {
        const baseX = Math.round((k / 9) * (width - 1));
        let bestFraction = 0;

        for (let dx = -searchRadius; dx <= searchRadius; dx++) {
            const x = baseX + dx;
            if (x < offset || x >= width - offset) continue;

            let hits = 0;
            let count = 0;

            for (let y = offset; y < height - offset; y += 2) {
                const c = data[y * width + x];
                const l = data[y * width + (x - offset)];
                const r = data[y * width + (x + offset)];
                if (Math.abs((l + r) * 0.5 - c) >= ridgeThreshold) {
                    hits++;
                }
                count++;
            }

            const fraction = count > 0 ? hits / count : 0;
            if (fraction > bestFraction) bestFraction = fraction;
        }

        if (bestFraction >= minLineFraction) verticalLines++;
    }

    let horizontalLines = 0;
    for (let k = 1; k <= 8; k++) {
        const baseY = Math.round((k / 9) * (height - 1));
        let bestFraction = 0;

        for (let dy = -searchRadius; dy <= searchRadius; dy++) {
            const y = baseY + dy;
            if (y < offset || y >= height - offset) continue;

            let hits = 0;
            let count = 0;

            for (let x = offset; x < width - offset; x += 2) {
                const c = data[y * width + x];
                const t = data[(y - offset) * width + x];
                const b = data[(y + offset) * width + x];
                if (Math.abs((t + b) * 0.5 - c) >= ridgeThreshold) {
                    hits++;
                }
                count++;
            }

            const fraction = count > 0 ? hits / count : 0;
            if (fraction > bestFraction) bestFraction = fraction;
        }

        if (bestFraction >= minLineFraction) horizontalLines++;
    }

    return {
        visible: verticalLines >= 6 && horizontalLines >= 6,
        verticalLines,
        horizontalLines,
        contrast
    };
}

async function computeBoardFingerprint(screenBuffer, boardRect = BOARD) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const rect = clampRect(boardRect, imgW, imgH);

    const { data } = await sharp(screenBuffer)
        .extract(rect)
        .resize(27, 27, { fit: "fill" })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    return data;
}

function boardDifference(fpA, fpB) {
    if (!fpA || !fpB || fpA.length !== fpB.length) return Infinity;
    let sum = 0;
    for (let i = 0; i < fpA.length; i++) {
        sum += Math.abs(fpA[i] - fpB[i]);
    }
    return sum / fpA.length;
}

async function classifyScreen(screenBuffer, calibration, boardRect = BOARD) {
    const completion = calibration?.banner && calibration?.playAgain
        ? await detectCompletionScreen(screenBuffer, calibration)
        : { visible: false };

    if (completion.visible) {
        return { state: "completion", completion, board: null };
    }

    const board = await isBoardVisible(screenBuffer, boardRect);
    if (board.visible) {
        return { state: "board", completion, board };
    }

    return { state: "unknown", completion, board };
}

// ---------- CALIBRATION VISUAL OVERLAY ----------

async function renderCalibrationOverlay(screenBuffer, cropRect, boxes, outputFile) {
    const { width: imgW, height: imgH } = await getImageSize(screenBuffer);
    const rect = clampRect(cropRect, imgW, imgH);

    const rectElements = boxes
        .filter(b => b && b.rect)
        .map(({ rect: r, color }) => {
            const x = Math.round(r.left - rect.left);
            const y = Math.round(r.top - rect.top);
            const w = Math.round(r.width);
            const h = Math.round(r.height);
            return (
                `<rect x="${x}" y="${y}" width="${w}" height="${h}" ` +
                `fill="none" stroke="${color}" stroke-width="3" />`
            );
        })
        .join("");

    const svg = Buffer.from(
        `<svg width="${rect.width}" height="${rect.height}" ` +
        `xmlns="http://www.w3.org/2000/svg">${rectElements}</svg>`
    );

    fs.mkdirSync(path.dirname(outputFile), { recursive: true });

    await sharp(screenBuffer)
        .extract(rect)
        .composite([{ input: svg, top: 0, left: 0 }])
        .png()
        .toFile(outputFile);
}

// ---------- MISSING CELL DETECTION ----------

const EMPTY_CELL_INSET_FRACTION = 0.24;
const EMPTY_CELL_RGB_DIFF_THRESHOLD = 75; // |dR|+|dG|+|dB| from cell median
const EMPTY_CELL_MAX_INK_FRACTION = 0.018; // < 1.8% ink pixels (~15 px) => empty

function medianFromHistogram(hist, total) {
    const target = Math.floor(total / 2);
    let acc = 0;

    for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc > target) return v;
    }

    return 0;
}

const MISTAKE_MIN_R = 195;
const MISTAKE_MIN_R_MINUS_G = 45;
const MISTAKE_MIN_R_MINUS_B = 20;
const MISTAKE_MIN_PIXEL_FRACTION = 0.35;

function isMistakeTint(r, g, b) {
    return (
        r >= MISTAKE_MIN_R &&
        r - g >= MISTAKE_MIN_R_MINUS_G &&
        r - b >= MISTAKE_MIN_R_MINUS_B
    );
}

function normalizeCellIndex(candidate) {
    if (typeof candidate === "number") {
        return Number.isInteger(candidate) && candidate >= 0 && candidate < 81
            ? candidate
            : null;
    }

    if (candidate && typeof candidate === "object") {
        if (
            Number.isInteger(candidate.index) &&
            candidate.index >= 0 &&
            candidate.index < 81
        ) {
            return candidate.index;
        }
        if (
            Number.isInteger(candidate.row) &&
            Number.isInteger(candidate.col) &&
            candidate.row >= 0 &&
            candidate.row < 9 &&
            candidate.col >= 0 &&
            candidate.col < 9
        ) {
            return candidate.row * 9 + candidate.col;
        }
    }

    return null;
}

function measureCellMetrics({
    data,
    width,
    height,
    channels,
    cellW,
    cellH,
    row,
    col,
    insetFraction,
    rgbDiffThreshold,
    maxInkFraction,
    mistakeMinFraction,
    histR,
    histG,
    histB
}) {
    const xStart = Math.max(0, Math.floor(col * cellW + cellW * insetFraction));
    const xEnd = Math.min(width, Math.ceil((col + 1) * cellW - cellW * insetFraction));
    const yStart = Math.max(0, Math.floor(row * cellH + cellH * insetFraction));
    const yEnd = Math.min(height, Math.ceil((row + 1) * cellH - cellH * insetFraction));

    if (xEnd <= xStart || yEnd <= yStart) return null;

    histR.fill(0);
    histG.fill(0);
    histB.fill(0);

    let total = 0;
    let mistakePixels = 0;

    for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
            const o = (y * width + x) * channels;
            const r = data[o];
            const g = data[o + 1];
            const b = data[o + 2];

            histR[r]++;
            histG[g]++;
            histB[b]++;
            total++;

            if (isMistakeTint(r, g, b)) {
                mistakePixels++;
            }
        }
    }

    if (total === 0) return null;

    const medR = medianFromHistogram(histR, total);
    const medG = medianFromHistogram(histG, total);
    const medB = medianFromHistogram(histB, total);

    let ink = 0;
    for (let y = yStart; y < yEnd; y++) {
        for (let x = xStart; x < xEnd; x++) {
            const o = (y * width + x) * channels;
            const diff =
                Math.abs(data[o] - medR) +
                Math.abs(data[o + 1] - medG) +
                Math.abs(data[o + 2] - medB);

            if (diff >= rgbDiffThreshold) {
                ink++;
            }
        }
    }

    const inkFraction = ink / total;
    const mistakeFraction = mistakePixels / total;
    const isMistake =
        isMistakeTint(medR, medG, medB) &&
        mistakeFraction >= mistakeMinFraction;
    const isEmpty = !isMistake && inkFraction < maxInkFraction;

    return {
        inkFraction,
        mistakeFraction,
        medRGB: `${medR},${medG},${medB}`,
        isMistake,
        isEmpty
    };
}

async function inspectCells(screenBuffer, boardRect, candidateIndices, options = {}) {
    const {
        insetFraction = EMPTY_CELL_INSET_FRACTION,
        rgbDiffThreshold = EMPTY_CELL_RGB_DIFF_THRESHOLD,
        maxInkFraction = EMPTY_CELL_MAX_INK_FRACTION,
        mistakeMinFraction = MISTAKE_MIN_PIXEL_FRACTION
    } = options;

    const { data, info } = await extractRawRegion(screenBuffer, boardRect);
    const { width, height, channels } = info;
    const cellW = width / 9;
    const cellH = height / 9;

    const cells = [];
    const empty = [];
    const filled = [];
    const mistakes = [];
    const seen = new Set();
    let checkedCount = 0;
    let invalidCount = 0;

    const histR = new Uint32Array(256);
    const histG = new Uint32Array(256);
    const histB = new Uint32Array(256);

    for (const candidate of candidateIndices || []) {
        const index = normalizeCellIndex(candidate);
        if (index === null) {
            invalidCount++;
            continue;
        }
        if (seen.has(index)) continue;
        seen.add(index);

        const row = Math.floor(index / 9);
        const col = index % 9;
        const metrics = measureCellMetrics({
            data,
            width,
            height,
            channels,
            cellW,
            cellH,
            row,
            col,
            insetFraction,
            rgbDiffThreshold,
            maxInkFraction,
            mistakeMinFraction,
            histR,
            histG,
            histB
        });

        if (!metrics) {
            invalidCount++;
            continue;
        }

        checkedCount++;
        const entry = { index, row, col, ...metrics };
        cells.push(entry);

        if (entry.isMistake) {
            mistakes.push(entry);
        } else if (entry.isEmpty) {
            empty.push(entry);
        } else {
            filled.push(entry);
        }
    }

    filled.sort((a, b) => a.inkFraction - b.inkFraction);

    return {
        cells,
        empty,
        mistakes,
        lowestFilled: filled.slice(0, 3),
        checkedCount,
        invalidCount
    };
}

async function findEmptyCells(screenBuffer, boardRect, candidateIndices, options = {}) {
    const result = await inspectCells(screenBuffer, boardRect, candidateIndices, options);
    return {
        empty: result.empty,
        lowestFilled: result.lowestFilled,
        checkedCount: result.checkedCount,
        invalidCount: result.invalidCount
    };
}

module.exports = {
    DEFAULT_TIMING,
    SAME_BOARD_MAX_DIFF,
    loadCalibration,
    saveCalibration,
    captureScreenBuffer,
    saveDebugScreenshot,
    getImageSize,
    clampRect,
    extractRawRegion,
    isGameWindowOpen,
    assertGameWindowOpen,
    findCompletionElementsInScreen,
    detectCompletionScreen,
    isBoardVisible,
    computeBoardFingerprint,
    boardDifference,
    classifyScreen,
    renderCalibrationOverlay,
    findEmptyCells,
    inspectCells
};