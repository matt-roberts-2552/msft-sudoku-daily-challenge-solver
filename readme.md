# Microsoft Sudoku Daily Challenge Solver

A collection of Node.js scripts designed to streamline achievements in **Microsoft Sudoku for Windows**.

The scripts capture your Sudoku board, preprocess the screenshot, uploads it to an online Sudoku scanner via temporary chrome window, solves the puzzle, and optionally enters the solution automatically.

## Features

- **Classic Sudoku** — Solves standard daily challenges, partial boards, and supports `Lucky 7's`, `X Marks the Spot`, `Four Corners`, and `Order Matters` achievement solutions.
- **Irregular Sudoku** — Handles puzzles with irregularly shaped regions using image-based region-wall detection.
- **Ice Breaker Sudoku** — Detects ice blocks and estimates all 3 active health states (3 HP intact, 2 HP partly cracked, 1 HP heavily cracked) using local-contrast crack analysis, plans optimal ice-clearing moves, dynamically tracks shattered cells during entry, and supports the `Ice Destroyer` achievement solution.
- **Shared Automation Modules** — Common screenshot, browser scanning, solving, and input logic lives under `lib/`.
- **Persistent Browser Profile (Ad Blocker Support)** — Uses Playwright's `launchPersistentContext` with a gitignored local profile folder so an ad blocker can stay active across runs without session lock conflicts.
- **Safety & Control Options** — Includes solve-only (`n`) mode, a pre-entry confirmation prompt, and an `Escape` abort key to stop cleanly mid-entry.

## Requirements

- [Microsoft Sudoku](https://apps.microsoft.com/detail/9wzdncrfhv60) — Windows desktop version
- [Node.js](https://nodejs.org/)
- Project dependencies installed via `npm install` (including `sharp` and `playwright`)
- An ad blocker installed in the persistent Playwright browser profile (recommended, as ads can frequently interrupt scanning)
- [Visual Studio Code](https://code.visualstudio.com/) (optional, for editing configuration and running scripts)

## Scripts & Structure

| Path | Description |
|---|---|
| `classic.js` | Solves standard Sudoku daily challenges and achievement sequences. |
| `irregular.js` | Solves irregular-region Sudoku daily challenges. |
| `ice.js` | Detects ice blocks and their HP, plans optimal ice-breaking or quad-break moves, and tracks live HP during auto-entry. |
| `lib/paths.js` | Shared screenshot and processed-image file paths (`CROP_FILE`, `CONTRAST_FILE`). |
| `lib/image.js` | Board capture and contrast-image preprocessing. |
| `lib/browser.js` | Persistent Playwright session management and SudokuSpoiler upload/scanning. |
| `lib/solver.js` | Puzzle validation, backtracking solver, and console board printing. |
| `lib/input.js` | Pre-entry confirmation prompt, `Escape` abort watcher, window focusing, and cell typing. |

## Solving Modes

When you run a script, you'll be prompted to choose a mode.

### `classic.js` and `irregular.js`

| Input | Mode | Behavior |
|---|---|---|
| `v` | Vertical | Solves only the first 4 columns. |
| `h` | Horizontal | Solves only the first 4 rows. |
| `n` | Solve only | Scans and prints the solution without automatic input. |
| `a` | Achievements | Opens the achievement sequence menu (`classic.js` supports `7` for `Lucky 7's`, `x` for `X Marks the Spot`, `4` for `Four Corners`, and `9` for `Order Matters`). |
| `Enter` | Full board | Solves the entire puzzle. |

### `ice.js`

| Input | Mode | Behavior |
|---|---|---|
| `n` | Solve only | Runs board detection, ice HP detection, solving, and move planning, printing all outputs without entering digits. |
| `a` | Achievements | Opens the achievement sequence menu. Supports `4` for `Ice Destroyer`. |
| Enter | Normal | Plans moves prioritizing (1) most living ice blocks hit per move, (2) highest combined HP among hit blocks, and (3) immediate destroys. Never selects a currently iced cell, and unlocks cleared cells once simulated HP reaches `0`. |

## Controls & Coordinate Format

- **Stop mid-entry:** Press **`Escape`** to abort automatic input cleanly.

## How It Works

1. **Capture** — Takes a screenshot of the Sudoku board (`sudoku-crop.png` / `CROP_FILE`) using coordinates configured for your window layout.
2. **Preprocess & Detect** — Generates a high-contrast image (`CONTRAST_FILE`) for digit scanning (in `ice.js`, `CONTRAST_MULTIPLIER = 4` and `CONTRAST_OFFSET = -100`). For Ice Breaker puzzles, `detectBoardBounds()` locates the four major dark-blue borders in each direction to compensate for thicker 3×3 separators, then `detectIce()` samples inside each inset cell to classify ice blocks as 3 HP, 2 HP, or 1 HP.
3. **Scan** — Opens a persistent Playwright browser context and uploads the contrast image to [SudokuSpoiler](https://sudokuspoiler.com/sudoku/9) (`/sudoku/9/scan`) to read the givens.
4. **Solve & Plan** — Validates the scanned givens, solves the puzzle, and computes either the full/partial board entries or the ice-breaking / quad-break move sequence.
5. **Enter** — After confirmation, focuses the game window and clicks/types each planned digit while updating live ice HP after each successful move.

**Why does a browser open?**

The scripts use a browser to upload the screenshot and retrieve the scanner's response. Direct API requests were unreliable when the system clock was backdated, so driving the page through Playwright (with a persistent profile to preserve an ad blocker) proved more practical.

## Setup

### 1. Download the repository

Clone the repository or download and extract it to a folder on your computer.

### 2. Install Node.js and dependencies

Install [Node.js](https://nodejs.org/), open the project folder in Visual Studio Code (or a terminal), and install dependencies:

```bash
npm install
```

### 3. Prepare Microsoft Sudoku

1. Open the **Windows desktop version** of Microsoft Sudoku. Emulators such as BlueStacks are not supported.
2. Position the Sudoku window on the **left side** of your screen, with your terminal on the right.
3. Open the daily challenge you want to solve.
4. Make sure the game window is not maximized or in fullscreen.

### 4. Configure the board coordinates

Run one of the scripts for the first time to generate the board crop (`sudoku-crop.png`):

```bash
node classic.js
```

Open the saved crop screenshot and verify that the entire Sudoku board is captured cleanly with roughly **10 pixels of margin** around its outside edges. If not, adjust the capture coordinates and dimensions in `config.js` and re-run until the crop lines up.

Once configured, you shouldn't need to change the coordinates unless you move or resize the game window.

### 5. Set up the persistent browser profile (recommended, for ad blocking)

Playwright launches a persistent profile stored in a gitignored folder inside the repository so an ad blocker stays installed across runs without causing profile lock conflicts. Install your preferred ad blocker in that browser profile once, and subsequent runs will reuse it automatically.

### 6. Calibrate `ice.js` (if needed)

`ice.js` measures dark fracture lines inside each cell using 1D luminance dips (`dipH`, `dipV`) across an inset region rather than raw brightness, separating intact (3 HP), partly cracked (2 HP), and heavily cracked (1 HP) blocks.

Because crack pixel percentages can vary slightly with window size and display scaling:

1. Run `node ice.js` and choose `n` (solve only).
2. Compare the `Sorted by crack% (for threshold tuning):` log line against the actual ice blocks on the board.
3. Set `ICE_HP_3_MAX_CRACK` near the midpoint between your highest 3 HP reading and lowest 2 HP reading, and `ICE_HP_2_MAX_CRACK` near the midpoint between your highest 2 HP reading and lowest 1 HP reading (if values overlap, inspect the printed `edge%` and `meanL` diagnostics).

### 7. Run a solver

```bash
node classic.js
```

```bash
node irregular.js
```

```bash
node ice.js
```

Follow the mode prompt, review the scanned board and planned moves, confirm auto-entry when ready, and keep the game window visible and unmoved while digits are being entered. Press **`Escape`** anytime to stop early.

## Known Limitations

- **Manual positioning:** Board capture coordinates still need to be configured by hand.
- **Screen layout & DPI sensitivity:** Moving or resizing the game window after configuration can misalign clicks and shift `crack%` measurements in `ice.js` or wall-thickness checks in `irregular.js`.
- **Irregular region walls:** Thin region dividers (such as 2-pixel walls) and low-contrast borders may require tuning `wallThreshold` or contrast parameters.
- **Ads and scanner changes:** Ads or layout changes on SudokuSpoiler can still interrupt scanning.
- **Auto-fill cells issue:** It is a rare known issue that when rapidly auto-filling cells with the solution, especially for Classic and Irregular, that a cell can be missed.

## Future Improvements

- [ ] **Better board detection** — Automatically locate the Sudoku board instead of requiring manual coordinates.
- [ ] **Automatic progression** — Detect completion screens (e.g., via grid-line contrast) and advance to the next challenge automatically.
- [ ] **Self-calibrating ice detection** — Normalize crack-percentage cutoffs automatically across different window sizes and DPI settings.

Contributions, suggestions, and improvements are welcome!

---

*This is a personal automation project for Microsoft Sudoku daily challenges. It is provided as-is, and some modes may require manual intervention.*
