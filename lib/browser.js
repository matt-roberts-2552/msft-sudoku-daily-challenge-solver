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

async function scanBoard(page, imageFile, scanPath, options = {}) {
    const {
        treatOAsZero = false,
        logGrid = false
    } = options;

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
        throw new Error("Unexpected scan response: " + JSON.stringify(result));
    }

    console.log("Scan confidence:", result.confidence);
    if (logGrid) {
        console.log("Scanned grid:", result.grid);
    }

    return result.grid.map((value, index) => {
        const digit = String(value).trim();

        if (digit === "" || digit === "0") return 0;
        if (treatOAsZero && /^[Oo]$/.test(digit)) return 0;

        const number = Number(digit);

        if (!Number.isInteger(number) || number < 1 || number > 9) {
            throw new Error(
                `Invalid scanned digit "${digit}" at cell ${index + 1}`
            );
        }

        return number;
    });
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
    applyMaskAndSolve
};
