"use client";

import { useMemo, useRef, useState, type ChangeEvent } from "react";
import * as XLSX from "xlsx";
import { AlertCircle, CheckCircle, Filter, Loader2, TrendingDown, TrendingUp, Upload, X } from "lucide-react";
import { calculatePnL, type InstrumentType, type Trade, type TradeSide } from "@/types/database";
import { createClient } from "@/lib/supabase/client";

type ImportTrade = Omit<Trade, "id" | "user_id" | "created_at" | "updated_at">;
type ParsedTrade = {
  trade: ImportTrade;
  sourceRow: number;
};
type FilterType = "ALL" | "CE" | "PE";
type ImportStatus = "idle" | "importing" | "done";

interface ImportTradesModalProps {
  isOpen: boolean;
  onClose: () => void;
  userId: string;
  isDark: boolean;
  onImportComplete: () => void;
}

const MAX_FILE_SIZE = 10 * 1024 * 1024;
const BATCH_SIZE = 100;
const INSTRUMENTS: InstrumentType[] = ["stock", "futures", "options", "forex", "commodity", "currency"];

function normalizeHeader(header: string): string {
  return header
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function parseNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;

  const cleaned = value.replace(/[₹,$\s]/g, "").replace(/,/g, "");
  if (!cleaned) return null;
  const number = Number(cleaned);
  return Number.isFinite(number) ? number : null;
}

function parseDate(value: unknown): string | null {
  const toIso = (year: number, month: number, day: number): string | null => {
    const date = new Date(year, month - 1, day);
    if (
      date.getFullYear() !== year ||
      date.getMonth() !== month - 1 ||
      date.getDate() !== day
    ) return null;
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  };

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return toIso(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }

  if (typeof value === "number") {
    const date = XLSX.SSF.parse_date_code(value);
    return date ? toIso(date.y, date.m, date.d) : null;
  }

  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const isoMatch = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    return toIso(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
  }

  const dayFirstMatch = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dayFirstMatch) {
    return toIso(Number(dayFirstMatch[3]), Number(dayFirstMatch[2]), Number(dayFirstMatch[1]));
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return toIso(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
}

function parseTime(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${String(value.getHours()).padStart(2, "0")}:${String(value.getMinutes()).padStart(2, "0")}:${String(value.getSeconds()).padStart(2, "0")}`;
  }

  if (typeof value === "number" && value >= 0 && value < 1) {
    const seconds = Math.round(value * 24 * 60 * 60) % (24 * 60 * 60);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remainingSeconds = seconds % 60;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
  }

  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] || 0);
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function parseRow(row: Record<string, unknown>, rowNumber: number): ParsedTrade {
  const values = new Map(
    Object.entries(row).map(([header, value]) => [normalizeHeader(header), value])
  );
  const get = (...headers: string[]) => {
    for (const header of headers) {
      const value = values.get(normalizeHeader(header));
      if (value !== undefined && value !== null && value !== "") return value;
    }
    return null;
  };
  function fail(message: string): never {
    throw new Error(`Row ${rowNumber}: ${message}`);
  }

  const symbol = String(get("symbol", "ticker", "instrument") || "").trim().toUpperCase();
  if (!symbol) fail("symbol is required");

  const sideValue = String(get("side", "trade_side", "direction") || "").trim().toLowerCase();
  const side: TradeSide | null = ["long", "buy"].includes(sideValue)
    ? "long"
    : ["short", "sell"].includes(sideValue)
      ? "short"
      : null;
  if (!side) fail("side must be long/buy or short/sell");

  const quantity = parseNumber(get("quantity", "qty", "volume"));
  if (quantity === null || quantity <= 0) fail("quantity must be greater than zero");

  const entryDate = parseDate(get("entry_date", "trade_date", "date"));
  if (!entryDate) fail("entry_date is missing or invalid");

  const entryPrice = parseNumber(get("entry_price", "buy_price", "average_entry_price"));
  if (entryPrice === null || entryPrice <= 0) fail("entry_price must be greater than zero");

  const instrumentValue = String(get("instrument_type", "instrument", "segment") || "").trim().toLowerCase();
  const rawOptionType = String(get("option_type", "option") || "").trim().toLowerCase();
  const optionType = ["ce", "call"].includes(rawOptionType)
    ? "call"
    : ["pe", "put"].includes(rawOptionType)
      ? "put"
      : null;
  if (rawOptionType && !optionType) fail("option_type must be CE/call or PE/put");

  const instrumentType = INSTRUMENTS.find(
    (instrument) => instrument === (instrumentValue || (optionType ? "options" : "stock"))
  );
  if (!instrumentType) fail("instrument_type is not supported");

  const exitDateValue = get("exit_date", "close_date");
  const exitPriceValue = get("exit_price", "sell_price", "average_exit_price");
  const exitDate = exitDateValue === null ? null : parseDate(exitDateValue);
  const exitPrice = exitPriceValue === null ? null : parseNumber(exitPriceValue);
  if (exitDateValue !== null && !exitDate) fail("exit_date is invalid");
  if (exitPriceValue !== null && (exitPrice === null || exitPrice <= 0)) fail("exit_price must be greater than zero");
  if ((exitDate === null) !== (exitPrice === null)) fail("exit_date and exit_price must both be provided for a closed trade");

  const parseOptionalNumber = (value: unknown, label: string): number | null => {
    if (value === null) return null;
    const number = parseNumber(value);
    if (number === null) fail(`${label} is invalid`);
    return number;
  };
  const parseOptionalTime = (value: unknown, label: string): string | null => {
    if (value === null) return null;
    const time = parseTime(value);
    if (!time) fail(`${label} is invalid`);
    return time;
  };

  const commission = parseOptionalNumber(get("commission"), "commission") ?? 0;
  const fees = parseOptionalNumber(get("fees", "charges"), "fees") ?? 0;
  const rawPnl = get("pnl", "net_pnl");
  const suppliedPnl = parseOptionalNumber(rawPnl, "pnl");
  if (rawPnl !== null && suppliedPnl === null) fail("pnl is invalid");
  const rawPnlPercentage = get("pnl_percentage");
  const pnlPercentage = parseOptionalNumber(rawPnlPercentage, "pnl_percentage");
  const rawOptionExpiry = get("option_expiry", "expiry_date");
  const optionExpiry = rawOptionExpiry === null ? null : parseDate(rawOptionExpiry);
  if (rawOptionExpiry !== null && !optionExpiry) fail("option_expiry is invalid");
  if (commission < 0 || fees < 0) fail("commission and fees cannot be negative");
  const calculated = exitPrice === null
    ? null
    : calculatePnL(side, entryPrice, exitPrice, quantity, commission, fees);

  const trade: ImportTrade = {
    symbol,
    instrument_type: instrumentType,
    side,
    quantity,
    entry_date: entryDate,
    entry_time: parseOptionalTime(get("entry_time", "time"), "entry_time"),
    entry_price: entryPrice,
    exit_date: exitDate,
    exit_time: parseOptionalTime(get("exit_time", "close_time"), "exit_time"),
    exit_price: exitPrice,
    stop_loss: parseOptionalNumber(get("stop_loss", "stoploss"), "stop_loss"),
    take_profit: parseOptionalNumber(get("take_profit", "target_price"), "take_profit"),
    risk_reward_ratio: null,
    commission,
    fees,
    pnl: calculated ? suppliedPnl ?? calculated.pnl : null,
    pnl_percentage: calculated ? pnlPercentage ?? calculated.pnl_percentage : null,
    strategy_id: null,
    setup_name: null,
    market_condition: null,
    emotional_state: null,
    confidence_level: null,
    discipline_score: null,
    mistakes_tags: null,
    pre_trade_notes: null,
    post_trade_notes: null,
    lessons_learned: null,
    screenshots: null,
    is_closed: exitPrice !== null,
    rules_followed: null,
    rules_broken: null,
    option_expiry: optionExpiry,
    option_strike: parseOptionalNumber(get("option_strike", "strike_price"), "option_strike"),
    option_type: optionType,
  };

  return { trade, sourceRow: rowNumber };
}

export default function ImportTradesModal({
  isOpen,
  onClose,
  userId,
  isDark,
  onImportComplete,
}: ImportTradesModalProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [parsedTrades, setParsedTrades] = useState<ParsedTrade[]>([]);
  const [filterSymbol, setFilterSymbol] = useState("ALL");
  const [filterType, setFilterType] = useState<FilterType>("ALL");
  const [status, setStatus] = useState<ImportStatus>("idle");
  const [fileError, setFileError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<string[]>([]);
  const [importErrors, setImportErrors] = useState<string[]>([]);
  const [imported, setImported] = useState(0);
  const [failed, setFailed] = useState(0);
  const [progress, setProgress] = useState(0);

  const symbols = useMemo(
    () => Array.from(new Set(parsedTrades.map(({ trade }) => trade.symbol))).sort(),
    [parsedTrades]
  );
  const filteredTrades = useMemo(
    () => parsedTrades.filter(({ trade }) => {
      if (filterSymbol !== "ALL" && trade.symbol !== filterSymbol) return false;
      if (filterType === "CE" && trade.option_type !== "call") return false;
      if (filterType === "PE" && trade.option_type !== "put") return false;
      return true;
    }),
    [parsedTrades, filterSymbol, filterType]
  );
  const totalPnl = filteredTrades.reduce((sum, { trade }) => sum + (trade.pnl || 0), 0);
  const wins = filteredTrades.filter(({ trade }) => (trade.pnl || 0) > 0).length;
  const losses = filteredTrades.filter(({ trade }) => (trade.pnl || 0) < 0).length;

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setParsedTrades([]);
    setRowErrors([]);
    setImportErrors([]);
    setFileError(null);
    setImported(0);
    setFailed(0);
    setProgress(0);
    setStatus("idle");

    if (file.size > MAX_FILE_SIZE) {
      setFileError("Choose a file smaller than 10 MB.");
      return;
    }

    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: true });
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      if (!firstSheet) {
        setFileError("The selected file has no readable worksheet.");
        return;
      }

      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(firstSheet, {
        defval: null,
        raw: true,
      });
      if (rows.length === 0) {
        setFileError("The selected file has no trade rows.");
        return;
      }

      const parsed: ParsedTrade[] = [];
      const errors: string[] = [];
      rows.forEach((row, index) => {
        try {
          parsed.push(parseRow(row, index + 2));
        } catch (error) {
          errors.push(error instanceof Error ? error.message : `Row ${index + 2}: invalid trade`);
        }
      });

      if (parsed.length === 0) {
        setFileError("No valid trades found. Check the required columns and values.");
      }
      setParsedTrades(parsed);
      setRowErrors(errors);
      setFilterSymbol("ALL");
      setFilterType("ALL");
    } catch (error) {
      console.error("Trade import parsing failed:", error);
      setFileError("Could not read this file. Use a valid CSV or Excel workbook.");
    }
  };

  const handleImport = async () => {
    if (!userId || filteredTrades.length === 0) return;

    setStatus("importing");
    setImportErrors([]);
    let importedCount = 0;
    let failedCount = 0;
    const errors: string[] = [];
    const supabase = createClient();

    for (let offset = 0; offset < filteredTrades.length; offset += BATCH_SIZE) {
      const entries = filteredTrades.slice(offset, offset + BATCH_SIZE);
      const batch = entries.map(({ trade }) => ({
        ...trade,
        user_id: userId,
      }));
      let batchError: string | null = null;
      try {
        const { error } = await supabase.from("trades").insert(batch);
        if (error) batchError = error.message;
      } catch (error) {
        batchError = error instanceof Error ? error.message : "Unexpected database error";
      }

      if (batchError) {
        failedCount += batch.length;
        errors.push(`Batch containing spreadsheet rows ${entries[0].sourceRow}-${entries[entries.length - 1].sourceRow} failed: ${batchError}`);
      } else {
        importedCount += batch.length;
      }

      setProgress(Math.round((Math.min(offset + batch.length, filteredTrades.length) / filteredTrades.length) * 100));
      setImported(importedCount);
      setFailed(failedCount);
    }

    setImportErrors(errors);
    setStatus("done");
    if (importedCount > 0) onImportComplete();
  };

  const handleClose = () => {
    if (status === "importing") return;
    setParsedTrades([]);
    setFilterSymbol("ALL");
    setFilterType("ALL");
    setStatus("idle");
    setFileError(null);
    setRowErrors([]);
    setImportErrors([]);
    setImported(0);
    setFailed(0);
    setProgress(0);
    if (fileInput.current) fileInput.current.value = "";
    onClose();
  };

  if (!isOpen) return null;

  const bg = isDark ? "bg-slate-800" : "bg-white";
  const border = isDark ? "border-slate-700" : "border-slate-200";
  const text = isDark ? "text-white" : "text-slate-900";
  const sub = isDark ? "text-slate-400" : "text-slate-600";
  const card = isDark ? "bg-slate-700/50" : "bg-slate-50";
  const filterButton = (active: boolean) => active
    ? "bg-indigo-600 text-white"
    : isDark
      ? "bg-slate-700 text-slate-300 hover:bg-slate-600"
      : "bg-slate-100 text-slate-700 hover:bg-slate-200";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/60 p-4">
      <div className={`my-8 w-full max-w-2xl rounded-2xl shadow-2xl ${bg}`}>
        <div className={`flex items-center justify-between border-b p-5 ${border}`}>
          <div className="flex items-center gap-3">
            <Upload className="h-6 w-6 text-indigo-500" />
            <div>
              <h2 className={`text-lg font-bold ${text}`}>Import Trades</h2>
              <p className={`text-xs ${sub}`}>Upload a CSV or Excel file with trade details</p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={status === "importing"}
            aria-label="Close import dialog"
            className={`rounded-lg p-2 transition ${isDark ? "text-slate-400 hover:bg-slate-700" : "text-slate-500 hover:bg-slate-100"} disabled:opacity-40`}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-5 p-5">
          {status === "idle" && (
            <div className="space-y-3">
              <input
                ref={fileInput}
                type="file"
                accept=".csv,.xlsx,.xls"
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                className={`w-full rounded-xl border border-dashed p-6 text-center transition ${isDark ? "border-slate-600 hover:border-indigo-400" : "border-slate-300 hover:border-indigo-500"}`}
              >
                <Upload className="mx-auto mb-2 h-6 w-6 text-indigo-500" />
                <span className={`font-medium ${text}`}>Choose a CSV or Excel file</span>
                <span className={`mt-1 block text-xs ${sub}`}>Maximum size: 10 MB</span>
              </button>
              <p className={`text-xs ${sub}`}>
                Required columns: symbol, side, quantity, entry_date, entry_price. Add exit_date and exit_price for closed trades. Optional: instrument_type, entry_time, exit_time, commission, fees, pnl, option_type, option_strike, option_expiry. Supplied pnl is treated as net; otherwise it is calculated after costs.
              </p>
              {fileError && (
                <p role="alert" className="flex items-center gap-2 text-sm text-red-500">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  {fileError}
                </p>
              )}
              {rowErrors.length > 0 && (
                <div className={`rounded-lg p-3 text-xs ${isDark ? "bg-amber-900/20 text-amber-300" : "bg-amber-50 text-amber-800"}`}>
                  <p className="font-semibold">{rowErrors.length} invalid row{rowErrors.length === 1 ? "" : "s"} will be skipped.</p>
                  {rowErrors.slice(0, 3).map((error, index) => <p key={`${error}-${index}`}>{error}</p>)}
                </div>
              )}
            </div>
          )}

          {parsedTrades.length > 0 && status === "idle" && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Filter className={`h-4 w-4 ${sub}`} />
                <label htmlFor="import-symbol" className={`text-sm font-medium ${sub}`}>Symbol</label>
                <select
                  id="import-symbol"
                  value={filterSymbol}
                  onChange={(event) => setFilterSymbol(event.target.value)}
                  className={`rounded-lg px-3 py-1.5 text-sm ${isDark ? "bg-slate-700 text-white" : "bg-slate-100 text-slate-900"}`}
                >
                  <option value="ALL">All</option>
                  {symbols.map((symbol) => <option key={symbol} value={symbol}>{symbol}</option>)}
                </select>
                <span className={`ml-2 text-sm font-medium ${sub}`}>Options</span>
                {(["ALL", "CE", "PE"] as const).map((type) => (
                  <button
                    type="button"
                    key={type}
                    onClick={() => setFilterType(type)}
                    className={`rounded-lg px-3 py-1 text-sm font-medium transition ${filterButton(filterType === type)}`}
                  >
                    {type}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className={`${card} rounded-xl p-4 text-center`}>
                  <div className={`text-2xl font-bold ${text}`}>{filteredTrades.length}</div>
                  <div className={`mt-1 text-xs ${sub}`}>Trades</div>
                </div>
                <div className={`${card} rounded-xl p-4 text-center`}>
                  <div className="text-2xl font-bold text-green-500">{wins}</div>
                  <div className={`mt-1 text-xs ${sub}`}>Wins</div>
                </div>
                <div className={`${card} rounded-xl p-4 text-center`}>
                  <div className="text-2xl font-bold text-red-500">{losses}</div>
                  <div className={`mt-1 text-xs ${sub}`}>Losses</div>
                </div>
              </div>

              <div className={`rounded-xl border p-4 ${border} ${totalPnl >= 0 ? (isDark ? "bg-green-900/20" : "bg-green-50") : (isDark ? "bg-red-900/20" : "bg-red-50")}`}>
                <div className="flex items-center justify-between">
                  <span className={`flex items-center gap-2 text-sm font-medium ${totalPnl >= 0 ? "text-green-500" : "text-red-500"}`}>
                    {totalPnl >= 0 ? <TrendingUp className="h-4 w-4" /> : <TrendingDown className="h-4 w-4" />}
                    Net P&amp;L (selected)
                  </span>
                  <span className={`text-xl font-bold ${totalPnl >= 0 ? "text-green-500" : "text-red-500"}`}>
                    {totalPnl >= 0 ? "+" : ""}₹{totalPnl.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
              </div>

              <div className={`divide-y overflow-hidden rounded-xl border ${border}`}>
                <div className={`border-b px-4 py-2 text-xs font-semibold ${sub} ${border}`}>
                  PREVIEW · showing {Math.min(6, filteredTrades.length)} of {filteredTrades.length}
                </div>
                {filteredTrades.slice(0, 6).map(({ trade }, index) => (
                  <div key={`${trade.symbol}-${trade.entry_date}-${index}`} className={`flex items-center justify-between px-4 py-2.5 text-sm ${isDark ? "hover:bg-slate-700/40" : "hover:bg-slate-50"}`}>
                    <div className="flex items-center gap-2">
                      {trade.option_type && (
                        <span className={`rounded px-1.5 py-0.5 text-xs font-bold ${trade.option_type === "call" ? "bg-blue-500/20 text-blue-400" : "bg-purple-500/20 text-purple-400"}`}>
                          {trade.option_type === "call" ? "CE" : "PE"}
                        </span>
                      )}
                      <span className={`font-medium ${text}`}>{trade.symbol}</span>
                      {trade.option_strike && <span className={`text-xs ${sub}`}>@{trade.option_strike}</span>}
                    </div>
                    <div className="flex items-center gap-3">
                      <span className={`text-xs ${sub}`}>{trade.entry_date}</span>
                      <span className={`text-sm font-bold ${(trade.pnl ?? 0) >= 0 ? "text-green-500" : "text-red-500"}`}>
                        {(trade.pnl ?? 0) >= 0 ? "+" : ""}₹{Math.abs(trade.pnl ?? 0).toFixed(2)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {status === "importing" && (
            <div className="space-y-3">
              <div className={`flex justify-between text-sm ${sub}`}>
                <span>Importing {imported + failed} / {filteredTrades.length}...</span>
                <span>{progress}%</span>
              </div>
              <div className={`h-3 w-full overflow-hidden rounded-full ${isDark ? "bg-slate-700" : "bg-slate-200"}`}>
                <div className="h-full rounded-full bg-indigo-500 transition-all" style={{ width: `${progress}%` }} />
              </div>
              <div className="flex items-center gap-2 text-sm text-indigo-500">
                <Loader2 className="h-4 w-4 animate-spin" />
                Please wait while trades are saved.
              </div>
            </div>
          )}

          {status === "done" && (
            <div className={`rounded-xl border p-5 text-center ${failed === 0 ? (isDark ? "bg-green-900/20 border-green-500/30" : "bg-green-50 border-green-200") : (isDark ? "bg-amber-900/20 border-amber-500/30" : "bg-amber-50 border-amber-200")}`}>
              {failed === 0
                ? <CheckCircle className="mx-auto mb-3 h-10 w-10 text-green-500" />
                : <AlertCircle className="mx-auto mb-3 h-10 w-10 text-amber-500" />}
              <div className={`mb-1 text-lg font-bold ${text}`}>Import finished</div>
              <div className="text-sm font-medium text-green-500">{imported} trades imported</div>
              {failed > 0 && <div className="mt-1 text-sm text-red-500">{failed} trades could not be imported.</div>}
              {rowErrors.length > 0 && (
                <div className="mt-1 text-sm text-amber-500">{rowErrors.length} invalid rows skipped.</div>
              )}
              {importErrors.map((error) => <p key={error} className="mt-2 text-left text-xs text-red-500">{error}</p>)}
            </div>
          )}
        </div>

        <div className={`flex items-center gap-3 border-t p-5 ${border}`}>
          <button
            type="button"
            onClick={handleClose}
            disabled={status === "importing"}
            className={`flex-1 rounded-lg px-4 py-3 font-medium transition ${isDark ? "bg-slate-700 text-white hover:bg-slate-600" : "bg-slate-200 text-slate-900 hover:bg-slate-300"} disabled:opacity-40`}
          >
            {status === "done" ? "Close" : "Cancel"}
          </button>
          {status === "idle" && (
            <button
              type="button"
              onClick={handleImport}
              disabled={filteredTrades.length === 0 || !userId}
              className="flex-1 rounded-lg bg-indigo-600 px-4 py-3 font-medium text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Import {filteredTrades.length} trades
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
