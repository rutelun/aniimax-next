const textDecoder = new TextDecoder();

export function decodeCsrProblem(bytes) {
    if (!bytes || bytes.byteLength < 24) return { lp: '', variables: 0 };
    if (bytes.byteOffset % 8 !== 0) bytes = bytes.slice();
    const hdr = new Uint32Array(bytes.buffer, bytes.byteOffset, 6);
    const numCols = hdr[0];
    const numRows = hdr[1];
    const nnz = hdr[2];
    const hasInts = hdr[3] !== 0;
    const metaLen = hdr[4];

    let off = bytes.byteOffset + 24;
    const buf = bytes.buffer;
    const colCost = new Float64Array(buf, off, numCols); off += numCols * 8;
    const colLower = new Float64Array(buf, off, numCols); off += numCols * 8;
    const colUpper = new Float64Array(buf, off, numCols); off += numCols * 8;
    const rowLower = new Float64Array(buf, off, numRows); off += numRows * 8;
    const rowUpper = new Float64Array(buf, off, numRows); off += numRows * 8;
    const values = new Float64Array(buf, off, nnz); off += nnz * 8;

    const starts = new Int32Array(buf, off, numRows + 1); off += (numRows + 1) * 4;
    const indices = new Int32Array(buf, off, nnz); off += nnz * 4;
    const integrality = new Int32Array(buf, off, numCols); off += numCols * 4;

    const metaStart = off - bytes.byteOffset;
    const meta = JSON.parse(textDecoder.decode(bytes.subarray(metaStart, metaStart + metaLen)));
    const csrLp = {
        numCols,
        numRows,
        sense: -1,
        colCost,
        colLower,
        colUpper,
        rowLower,
        rowUpper,
        matrix: {
            format: 'csr',
            numRows,
            numCols,
            starts,
            indices,
            values,
        },
    };
    meta.csrLp = csrLp;
    meta.csr = hasInts ? { ...csrLp, integrality } : csrLp;
    meta.csrIntegrality = integrality;
    return meta;
}

export function csrToParsedLinear(csr, integrality) {
    const { numCols, numRows, colCost, colLower, colUpper, rowLower, rowUpper, matrix } = csr;
    const { starts, indices, values } = matrix;
    const costs = Array.from(colCost);
    const bounds = Array.from({ length: numCols }, (_, i) => [colLower[i], colUpper[i]]);
    const integers = Array.from({ length: numCols }, (_, i) => Boolean(integrality?.[i]));
    const rows = new Array(numRows);
    for (let r = 0; r < numRows; r++) {
        const s = starts[r], e = starts[r + 1];
        const coefficients = new Array(e - s);
        for (let k = s; k < e; k++) {
            coefficients[k - s] = [indices[k], values[k]];
        }
        rows[r] = { lo: rowLower[r], hi: rowUpper[r], coefficients };
    }
    return { costs, bounds, integers, rows };
}

export function appendRowsToCsrLp(csrLp, extraRows) {
    if (!extraRows.length) return csrLp;
    const oldRows = csrLp.numRows;
    const newRows = oldRows + extraRows.length;
    const oldNnz = csrLp.matrix.values.length;
    let extraNnz = 0;
    for (const row of extraRows) extraNnz += row.indices.length;
    const newNnz = oldNnz + extraNnz;

    const rowLower = new Float64Array(newRows);
    rowLower.set(csrLp.rowLower);
    const rowUpper = new Float64Array(newRows);
    rowUpper.set(csrLp.rowUpper);
    const starts = new Int32Array(newRows + 1);
    starts.set(csrLp.matrix.starts);
    const indices = new Int32Array(newNnz);
    indices.set(csrLp.matrix.indices);
    const values = new Float64Array(newNnz);
    values.set(csrLp.matrix.values);

    let cursor = oldNnz;
    for (let i = 0; i < extraRows.length; i++) {
        const row = extraRows[i];
        const r = oldRows + i;
        rowLower[r] = row.lo;
        rowUpper[r] = row.hi;
        for (let k = 0; k < row.indices.length; k++) {
            indices[cursor] = row.indices[k];
            values[cursor] = row.values[k];
            cursor++;
        }
        starts[r + 1] = cursor;
    }

    return {
        ...csrLp,
        numRows: newRows,
        rowLower,
        rowUpper,
        matrix: {
            format: 'csr',
            numRows: newRows,
            numCols: csrLp.numCols,
            starts,
            indices,
            values,
        },
    };
}
