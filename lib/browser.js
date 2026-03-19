const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const { PROFILE_DIR } = require("./paths");

function ensureProfileExists(profileDir = PROFILE_DIR) {
    const preferencesFile = path.join(profileDir, "Default", "Preferences");

    if (!fs.existsSync(preferencesFile)) {
        throw new Error(`No profile found at: ${profileDir}`);
    }
}

async function withSudokuPage(url, imageFile, callback, options = {}) {
    const {
        profileDir = PROFILE_DIR,
        uploadWaitMs = 1500
    } = options;

    ensureProfileExists(profileDir);

    const context = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        channel: "chrome",
        ignoreHTTPSErrors: true,
        // Keep Playwright from passing --disable-extensions so the ad blocker loads
        ignoreDefaultArgs: ["--disable-extensions"]
    });

    try {
        // Reuse the initial tab opened by launchPersistentContext
        const page = context.pages()[0] || await context.newPage();

        await page.goto(url, { waitUntil: "domcontentloaded" });

        const [fileChooser] = await Promise.all([
            page.waitForEvent("filechooser"),
            page.locator("#uploadBtn").click()
        ]);

        await fileChooser.setFiles(imageFile);
        await page.waitForTimeout(uploadWaitMs);

        return await callback(page);
    } finally {
        await context.close();
    }
}

class InvalidScanError extends Error {
    constructor(message, { invalidCells, rawGrid, confidence, attempt } = {}) {
        super(message);
        this.name = "InvalidScanError";
        this.code = "INVALID_SCAN_VALUE";
        this.invalidCells = invalidCells || [];
        this.rawGrid = rawGrid || [];
        this.confidence = confidence;
        this.attempt = attempt;
    }
}

async function requestScan(page, imageFile, scanPath) {
    const imageBase64 = fs.readFileSync(imageFile).toString("base64");

    const result = await page.evaluate(
        async ({ imageBase64, scanPath }) => {
            const binary = atob(imageBase64);
            const bytes = new Uint8Array(binary.length);

            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }

            const form = new FormData();
            form.append(
                "image",
                new Blob([bytes], { type: "image/png" }),
                "sudoku.png"
            );

            const response = await fetch(scanPath, {
                method: "POST",
                body: form
            });

            const text = await response.text();

            if (!response.ok) {
                throw new Error(`Scan failed: HTTP ${response.status}: ${text}`);
            }

            try {
                return JSON.parse(text);
            } catch {
                throw new Error(`Scan returned non-JSON data: ${text}`);
            }
        },
        { imageBase64, scanPath }
    );

    if (!Array.isArray(result.grid) || result.grid.length !== 81) {
        const err = new Error("Unexpected scan response: " + JSON.stringify(result));
        err.code = "UNEXPECTED_SCAN_RESPONSE";
        err.response = result;
        throw err;
    }

    return result;
}

function parseScannedGrid(rawGrid, { allowZeroAtIndices = null } = {}) {
    const allowedSet = allowZeroAtIndices ? new Set(allowZeroAtIndices) : null;
    const invalidCells = [];
    const allowedZeroCells = [];

    const grid = rawGrid.map((value, index) => {
        const digit = String(value).trim();

        // Only a blank string represents an empty cell in the OCR response.
        // Internally, the returned array still uses 0 for empty cells.
        if (digit === "") return 0;

        // Valid Sudoku clues are strictly single digits 1-9.
        if (/^[1-9]$/.test(digit)) {
            return Number(digit);
        }

        const isZeroLike = digit === "0" || /^[Oo]$/.test(digit);
        const row = Math.floor(index / 9);
        const col = index % 9;
        const label = `C${col + 1}R${row + 1}`;

        if (isZeroLike && allowedSet?.has(index)) {
            allowedZeroCells.push({ index, row, col, label, value: digit });
            return 0;
        }

        invalidCells.push({
            index,
            row,
            col,
            label,
            value: digit,
            reason: isZeroLike ? "zero_or_letter_o" : "invalid_token"
        });
        return -1;
    });

    return { grid, invalidCells, allowedZeroCells };
}

function resolveNextRetryCandidate(retryImages, startIdx, currentImage, currentLabel, retrySameImage) {
    let idx = startIdx;

    while (idx < retryImages.length) {
        const candidate = retryImages[idx++];

        if (typeof candidate === "string") {
            if (candidate && fs.existsSync(candidate)) {
                return { imageFile: candidate, label: "", prepare: null, nextIdx: idx };
            }
        } else if (candidate && typeof candidate === "object" && candidate.file) {
            const prepare = typeof candidate.prepare === "function" ? candidate.prepare : null;
            if (prepare || fs.existsSync(candidate.file)) {
                return {
                    imageFile: candidate.file,
                    label: candidate.label || "",
                    prepare,
                    nextIdx: idx
                };
            }
        }
    }

    if (retrySameImage) {
        return {
            imageFile: currentImage,
            label: currentLabel,
            prepare: null,
            nextIdx: idx
        };
    }

    return null;
}

async function scanBoard(page, imageFile, scanPath, options = {}) {
    const {
        treatOAsZero = false,
        logGrid = false,
        retryImages = [],
        retrySameImage = false,
        maxRetries = Math.max(retryImages.length, retrySameImage ? 1 : 0),
        retryDelayMs = 400,
        allowZeroAtIndices = null
    } = options;

    if (treatOAsZero && !allowZeroAtIndices) {
        console.warn(
            "Warning: treatOAsZero is ignored so '0'/'O' triggers a re-read instead of silently becoming empty."
        );
    }

    const formatLabel = (file, label) =>
        label ? `${path.basename(file)} [${label}]` : path.basename(file);

    const totalAttempts = 1 + Math.max(0, maxRetries);
    let currentImage = imageFile;
    let currentLabel = "";
    let retryImageIdx = 0;
    let lastError = null;

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
        let result = null;

        try {
            result = await requestScan(page, currentImage, scanPath);
        } catch (err) {
            if (err?.code !== "UNEXPECTED_SCAN_RESPONSE") {
                throw err;
            }
            console.warn(
                `Unexpected scan response on attempt ${attempt}/${totalAttempts} ` +
                `(${formatLabel(currentImage, currentLabel)}): ${err.message}`
            );
            lastError = err;
        }

        if (result) {
            console.log(
                `Scan confidence (attempt ${attempt}/${totalAttempts}, ` +
                `${formatLabel(currentImage, currentLabel)}):`,
                result.confidence
            );
            if (logGrid) {
                console.log("Scanned grid:", result.grid);
            }

            const { grid, invalidCells, allowedZeroCells } = parseScannedGrid(result.grid, {
                allowZeroAtIndices
            });

            if (allowedZeroCells.length > 0) {
                const okList = allowedZeroCells.map(c => `${c.label}="${c.value}"`).join(", ");
                console.warn(`Allowed non-digit on excluded cell(s): ${okList} -> treated as empty.`);
            }

            if (invalidCells.length === 0) {
                if (attempt > 1) {
                    console.log(
                        `Re-read succeeded on attempt ${attempt} ` +
                        `(${formatLabel(currentImage, currentLabel)}).`
                    );
                }
                return grid;
            }

            const badList = invalidCells.map(c => `${c.label}="${c.value}"`).join(", ");
            console.warn(
                `Invalid scanned cell value(s) on attempt ${attempt}/${totalAttempts}: ${badList}`
            );

            lastError = new InvalidScanError(
                `Scan returned invalid Sudoku value(s): ${badList}`,
                {
                    invalidCells,
                    rawGrid: result.grid,
                    confidence: result.confidence,
                    attempt
                }
            );
        }

        if (attempt === totalAttempts) break;

        const next = resolveNextRetryCandidate(
            retryImages,
            retryImageIdx,
            currentImage,
            currentLabel,
            retrySameImage
        );
        if (!next) break;

        retryImageIdx = next.nextIdx;
        if (retryDelayMs > 0) {
            await page.waitForTimeout(retryDelayMs);
        }
        if (next.prepare) {
            await next.prepare();
        }
        if (!fs.existsSync(next.imageFile)) {
            console.warn(`Retry image missing after prepare: ${next.imageFile}`);
            break;
        }

        currentImage = next.imageFile;
        currentLabel = next.label;
    }

    throw lastError;
}

async function applyMaskAndSolve(page, original, mask) {
    const cells = page.locator("#grid input[data-mask]");
    await cells.first().waitFor();

    const count = await cells.count();

    if (count !== 81 || mask.length !== 81 || original.length !== 81) {
        throw new Error(
            `Expected 81 cells, clues, and mask entries; found ${count} cells.`
        );
    }

    await cells.evaluateAll((inputs, args) => {
        const { original, mask } = args;

        inputs.forEach((input, index) => {
            const digit = original[index] === 0 ? "" : String(original[index]);

            const valueSetter = Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value"
            ).set;

            valueSetter.call(input, digit);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));

            const region = String(mask[index]);
            input.dataset.mask = region;

            for (const className of [...input.classList]) {
                if (/^color-\d+$/.test(className)) {
                    input.classList.remove(className);
                }
            }

            input.classList.add(`color-${region}`);
        });
    }, { original, mask });

    console.log("Applied scanned clues and generated region mask.");

    const before = await cells.evaluateAll(inputs =>
        inputs.map(input => input.value.trim())
    );

    const actualClues = before.map(value => {
        if (value === "") return 0;
        const n = Number(value);
        return Number.isInteger(n) && n >= 1 && n <= 9 ? n : -1;
    });

    if (actualClues.some((value, index) => value !== original[index])) {
        throw new Error(
            "The website did not retain the scanned clues. " +
            "Cannot safely click Solve."
        );
    }

    const actualMask = await cells.evaluateAll(inputs =>
        inputs.map(input => Number(input.dataset.mask))
    );

    if (actualMask.some((value, index) => value !== mask[index])) {
        throw new Error("The website did not retain the region mask.");
    }

    await page.locator("#solveButton").click();
    console.log("Clicked Solve.");

    await page.waitForTimeout(1000);

    const solvedValues = await cells.evaluateAll(inputs =>
        inputs.map(input => input.value.trim())
    );

    const solution = solvedValues.map((value, index) => {
        if (!value) return 0;

        const n = Number(value);

        if (!Number.isInteger(n) || n < 1 || n > 9) {
            throw new Error(
                `Invalid solved value "${value}" in cell ${index + 1}.`
            );
        }

        return n;
    });

    if (solution.some(value => value === 0)) {
        throw new Error(
            "The website's Solve button did not fill every cell. " +
            "The site may require its internal mask state to be updated, " +
            "rather than only changing data-mask attributes."
        );
    }

    return solution;
}

module.exports = {
    withSudokuPage,
    scanBoard,
    applyMaskAndSolve,
    InvalidScanError
};
