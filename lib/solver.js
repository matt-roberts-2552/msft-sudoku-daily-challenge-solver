function getCandidates(board, index, mask = null) {
    const row = Math.floor(index / 9);
    const col = index % 9;
    const used = new Set();

    for (let i = 0; i < 9; i++) {
        used.add(board[row * 9 + i]);
        used.add(board[i * 9 + col]);
    }

    if (mask) {
        const regionId = mask[index];
        for (let i = 0; i < 81; i++) {
            if (i !== index && mask[i] === regionId) {
                used.add(board[i]);
            }
        }
    } else {
        const boxRow = Math.floor(row / 3) * 3;
        const boxCol = Math.floor(col / 3) * 3;

        for (let r = boxRow; r < boxRow + 3; r++) {
            for (let c = boxCol; c < boxCol + 3; c++) {
                used.add(board[r * 9 + c]);
            }
        }
    }

    const candidates = [];

    for (let n = 1; n <= 9; n++) {
        if (!used.has(n)) candidates.push(n);
    }

    return candidates;
}

function solve(board, mask = null) {
    let bestIndex = -1;
    let bestCandidates = null;

    for (let i = 0; i < 81; i++) {
        if (board[i] !== 0) continue;

        const candidates = getCandidates(board, i, mask);

        if (candidates.length === 0) return false;

        if (
            bestCandidates === null ||
            candidates.length < bestCandidates.length
        ) {
            bestIndex = i;
            bestCandidates = candidates;
        }

        if (candidates.length === 1) break;
    }

    if (bestIndex === -1) return true;

    for (const digit of bestCandidates) {
        board[bestIndex] = digit;

        if (solve(board, mask)) return true;
    }

    board[bestIndex] = 0;
    return false;
}

function validateGivens(board, mask = null) {
    for (let i = 0; i < 81; i++) {
        const value = board[i];

        if (!Number.isInteger(value) || value < 0 || value > 9) {
            throw new Error(`Invalid digit at cell ${i + 1}: ${value}`);
        }

        if (value === 0) continue;

        board[i] = 0;
        const valid = getCandidates(board, i, mask).includes(value);
        board[i] = value;

        if (!valid) {
            throw new Error(
                `Contradictory scanned digit ${value} at row ` +
                `${Math.floor(i / 9) + 1}, column ${(i % 9) + 1}`
            );
        }
    }
}

function validateSolution(original, solution, mask = null) {
    if (solution.length !== 81 || solution.some(n => n < 1 || n > 9)) {
        throw new Error("Solution is incomplete or contains invalid digits.");
    }

    for (let i = 0; i < 81; i++) {
        if (original[i] !== 0 && solution[i] !== original[i]) {
            throw new Error(`Solution changed original clue at cell ${i + 1}.`);
        }
    }

    for (let i = 0; i < 9; i++) {
        const row = solution.slice(i * 9, i * 9 + 9);
        const col = Array.from({ length: 9 }, (_, r) => solution[r * 9 + i]);

        if (new Set(row).size !== 9) {
            throw new Error(`Solution has a duplicate in row ${i + 1}.`);
        }

        if (new Set(col).size !== 9) {
            throw new Error(`Solution has a duplicate in column ${i + 1}.`);
        }
    }

    if (mask) {
        for (const regionId of new Set(mask)) {
            const region = solution.filter((_, index) => mask[index] === regionId);

            if (region.length !== 9 || new Set(region).size !== 9) {
                throw new Error(`Solution has a duplicate in region ${regionId}.`);
            }
        }
    } else {
        for (let br = 0; br < 3; br++) {
            for (let bc = 0; bc < 3; bc++) {
                const box = [];
                for (let r = br * 3; r < br * 3 + 3; r++) {
                    for (let c = bc * 3; c < bc * 3 + 3; c++) {
                        box.push(solution[r * 9 + c]);
                    }
                }
                if (new Set(box).size !== 9) {
                    throw new Error(
                        `Solution has a duplicate in box (${br + 1}, ${bc + 1}).`
                    );
                }
            }
        }
    }
}

function printBoard(grid, title = "Solved grid:") {
    console.log(`\n${title}`);
    for (let row = 0; row < 9; row++) {
        console.log(grid.slice(row * 9, row * 9 + 9).join(" "));
    }
}

module.exports = {
    getCandidates,
    solve,
    validateGivens,
    validateSolution,
    printBoard
};
