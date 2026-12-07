// src/app/dashboard/trading/dashboard/hooks/useDashboardData.ts
"use client";

import { useState, useEffect, useCallback } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  getTrades,
  getStrategies,
  getQuickNotes,
  calculateTradingStats,
} from "@/lib/supabase/trading-helpers";
import type { TradeWithStrategy, Strategy, QuickNote, TradingStats } from "@/types/database";

export interface DashboardData {
  stats: TradingStats | null;
  trades: TradeWithStrategy[];
  strategies: Strategy[];
  recentNotes: QuickNote[];
  equityCurve: { date: string; balance: number }[];
  monthlyPnL: { month: string; pnl: number }[];
  calendarData: { date: string; pnl: number }[];
  strategyPerformance: { name: string; winRate: number; pnl: number }[];
  bestTradingDays: { day: string; winRate: number; avgPnl: number }[];
  initialCapital: number;
  loading: boolean;
  error: string | null;
}

export function useDashboardData(userId: string | null) {
  const [data, setData] = useState<DashboardData>({
    stats: null,
    trades: [],
    strategies: [],
    recentNotes: [],
    equityCurve: [],
    monthlyPnL: [],
    calendarData: [],
    strategyPerformance: [],
    bestTradingDays: [],
    initialCapital: 0,
    loading: true,
    error: null,
  });

  const fetchDashboardData = useCallback(async () => {
    if (!userId) {
      return;
    }

    try {
      setData((prev) => ({ ...prev, loading: true, error: null }));

      const supabase = createClient();

      // Fetch user's initial capital from profile
      const { data: profile } = await supabase
        .from("profiles")
        .select("initial_capital")
        .eq("id", userId)
        .single();

      const initialCapital = profile?.initial_capital || 0;

      // Fetch all data in parallel
      const [statsResult, tradesResult, strategiesResult, notesResult] = await Promise.all([
        calculateTradingStats(userId),
        getTrades(userId),
        getStrategies(userId),
        getQuickNotes(userId),
      ]);

      if (statsResult.error || tradesResult.error || strategiesResult.error || notesResult.error) {
        throw new Error("Failed to load dashboard data");
      }

      const trades = tradesResult.data || [];
      const strategies = strategiesResult.data || [];
      const notes = notesResult.data || [];
      const stats = statsResult.data;

      // Calculate Equity Curve
      const closedTrades = trades
        .filter((trade) => trade.is_closed && trade.pnl !== null)
        .sort((a, b) => {
          const dateDifference = new Date(a.exit_date || a.entry_date).getTime() -
            new Date(b.exit_date || b.entry_date).getTime();
          return dateDifference || (a.exit_time || a.entry_time || "").localeCompare(
            b.exit_time || b.entry_time || ""
          );
        });
      
      let equityCurve: { date: string; balance: number }[] = [];

      if (initialCapital > 0) {
        // Show equity curve with initial capital
        let runningBalance = initialCapital;
        
        // Add starting point
        if (closedTrades.length > 0) {
          equityCurve.push({
            date: closedTrades[0].exit_date || closedTrades[0].entry_date,
            balance: initialCapital,
          });
        }

        // Add each trade
        equityCurve = [
          ...equityCurve,
          ...closedTrades.map((trade) => {
            runningBalance += trade.pnl || 0;
            return {
              date: trade.exit_date || trade.entry_date,
              balance: Math.round(runningBalance * 100) / 100,
            };
          })
        ];
      } else {
        // Show cumulative P&L curve (no initial capital set)
        let cumulativePnL = 0;
        equityCurve = closedTrades.map((trade) => {
          cumulativePnL += trade.pnl || 0;
          return {
            date: trade.exit_date || trade.entry_date,
            balance: Math.round(cumulativePnL * 100) / 100,
          };
        });
      }

      // Calculate Monthly P&L
      const monthlyMap = new Map<string, number>();
      closedTrades.forEach((trade) => {
        const date = new Date(trade.exit_date || trade.entry_date);
        const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
        monthlyMap.set(monthKey, (monthlyMap.get(monthKey) || 0) + (trade.pnl || 0));
      });

      const monthlyPnL = Array.from(monthlyMap.entries())
        .map(([month, pnl]) => ({ month, pnl: Math.round(pnl * 100) / 100 }))
        .sort((a, b) => a.month.localeCompare(b.month))
        .slice(-6);

      // Calculate Calendar Data — full current Financial Year (Apr 1 → today)
      const now = new Date();
      const fyStartYear = now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear();
      const fyStart = new Date(fyStartYear, 3, 1); // April 1

      const calendarMap = new Map<string, number>();
      const fyTrades = closedTrades.filter((trade) => {
        const tradeDate = new Date(trade.exit_date || trade.entry_date);
        return tradeDate >= fyStart && tradeDate <= now;
      });

      fyTrades.forEach((trade) => {
        // Normalize to YYYY-MM-DD only (strip time)
        const dateKey = (trade.exit_date || trade.entry_date).split("T")[0];
        calendarMap.set(dateKey, (calendarMap.get(dateKey) || 0) + (trade.pnl || 0));
      });

      const calendarData = Array.from(calendarMap.entries()).map(([date, pnl]) => ({
        date,
        pnl: Math.round(pnl * 100) / 100,
      }));

      // Strategy Performance
      const strategyPerformance = strategies
        .map((strategy) => {
          const strategyTrades = closedTrades.filter(
            (trade) => trade.strategy_id === strategy.id
          );
          const wins = strategyTrades.filter((trade) => (trade.pnl || 0) > 0).length;
          const pnl = strategyTrades.reduce((sum, trade) => sum + (trade.pnl || 0), 0);

          return {
            name: strategy.name,
            winRate: strategyTrades.length > 0 ? Math.round((wins / strategyTrades.length) * 100) : 0,
            pnl: Math.round(pnl * 100) / 100,
            tradeCount: strategyTrades.length,
          };
        })
        .filter((strategy) => strategy.tradeCount > 0)
        .sort((a, b) => b.pnl - a.pnl)
        .slice(0, 5);

      // Best Trading Days
      const dayMap = new Map<string, { trades: number; wins: number; totalPnl: number }>();
      const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

      closedTrades.forEach((trade) => {
        const dayName = dayNames[new Date(trade.entry_date).getDay()];
        const current = dayMap.get(dayName) || { trades: 0, wins: 0, totalPnl: 0 };
        dayMap.set(dayName, {
          trades: current.trades + 1,
          wins: current.wins + ((trade.pnl || 0) > 0 ? 1 : 0),
          totalPnl: current.totalPnl + (trade.pnl || 0),
        });
      });

      const bestTradingDays = Array.from(dayMap.entries())
        .map(([day, data]) => ({
          day,
          winRate: data.trades > 0 ? Math.round((data.wins / data.trades) * 100) : 0,
          avgPnl: data.trades > 0 ? Math.round(data.totalPnl / data.trades) : 0,
        }))
        .sort((a, b) => b.winRate - a.winRate);

      // Recent notes (last 5)
      const recentNotes = notes
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 5);

      setData({
        stats,
        trades: trades.slice(0, 10),
        strategies,
        recentNotes,
        equityCurve,
        monthlyPnL,
        calendarData,
        strategyPerformance,
        bestTradingDays,
        initialCapital,
        loading: false,
        error: null,
      });
    } catch (err) {
      console.error("Dashboard data error:", err);
      setData((prev) => ({
        ...prev,
        loading: false,
        error: "Failed to load dashboard data",
      }));
    }
  }, [userId]);

  useEffect(() => {
    fetchDashboardData();
  }, [fetchDashboardData]);

  return { ...data, refresh: fetchDashboardData };
}