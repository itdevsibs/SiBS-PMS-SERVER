// Empty is an evidence-based condition, not a synonym for invalid records.
import { getCellSourceValue } from "../shared/workbookReaderService.js";

export const EMPTY_IMPORT_FILE = "EMPTY_IMPORT_FILE";
export const EMPTY_IMPORT_MESSAGE = "The uploaded file does not contain any data records. Please select a file with data and try again.";

function hasValue(cell, readableOnly = false) {
  // Uncalculated formulas and Excel errors are not proof of emptiness.
  const raw = cell?.value;
  if (!readableOnly && raw && typeof raw === "object" &&
      ("formula" in raw || "sharedFormula" in raw) && raw.result == null) return true;
  const value = getCellSourceValue(cell);
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function rowAt(sheet, n) {
  // ExcelJS findRow avoids allocating a row for a formatted/sparse gap.
  return typeof sheet.findRow === "function" ? sheet.findRow(n) : sheet.getRow(n);
}

function nonEmptyCells(row, columns = null) {
  const cells = [];
  row?.eachCell({ includeEmpty: false }, (cell, column) => {
    if ((!columns || columns.has(column)) && hasValue(cell, columns !== null)) cells.push(cell);
  });
  return cells;
}

export function worksheetHasValues(sheet, afterRow = 0, columns = null) {
  if (!sheet) return false;
  for (let n = afterRow + 1; n <= sheet.rowCount; n++) {
    if (nonEmptyCells(rowAt(sheet, n), columns).length) return true;
  }
  return false;
}

// Only known report metadata is recognized. Arbitrary text, headers for a
// different report, and unknown formulas must go through structure validation.
const METADATA_LABELS = new Set(["start date", "end date", "timezone", "project", "task order", "skill group"]);
const normalize = v => String(v ?? "").trim().replace(/\s+/g, " ").replace(/:$/, "").toLowerCase();

export function isKnownMetadataOnlySheet(sheet, headerRowNumber, titles = []) {
  const allowedTitles = new Set(titles.filter(Boolean).map(normalize));
  for (let n = 1; n <= sheet.rowCount; n++) {
    const values = nonEmptyCells(rowAt(sheet, n)).map(getCellSourceValue);
    if (!values.length) continue;
    if (n >= headerRowNumber) return false;
    if (values.length === 1 && allowedTitles.has(normalize(values[0]))) continue;
    if (values.length <= 2 && METADATA_LABELS.has(normalize(values[0]))) continue;
    return false;
  }
  return true;
}
