import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import db, { type Consumer } from '../lib/db';
import { supabase } from '../lib/supabase';
import { AgentBottomNav } from '../components/AgentBottomNav';
import { 
  Send, 
  Trash2, 
  Plus, 
  Copy, 
  Check, 
  ClipboardList, 
  Search, 
  FileText,
  Loader2, 
  ChevronRight, 
  MapPin, 
  CheckCheck, 
  XCircle, 
  X, 
  Camera, 
  Users, 
  Save, 
  ChevronDown, 
  ChevronUp,
  Minus,
  RefreshCw,
  ArrowLeft,
  AlertTriangle,
  ShieldAlert,
  RotateCcw,
  CheckCircle2,
  Sparkles,
  Clock,
  Globe,
  Printer,
  Archive,
  Ban,
  ListChecks,
  Pencil
} from 'lucide-react';
import toast from 'react-hot-toast';
import { LiveCameraScannerModal } from '../components/LiveCameraScannerModal';
import { matchConsumerWithDatabase, searchConsumers } from '../lib/consumerMatcher';
import { numberKey } from '../lib/scanUtils';
import { isCurrentStaffOrManager, refreshCurrentStaffPermission } from '../lib/staffAuth';
import { isDayLocked, unlockDay } from '../lib/dayLock';
import { getIstDateString } from '../lib/dateUtils';
import { logGodownAudit } from '../lib/godownAudit';
import { 
  getDayEndDeliveryBoys, 
  fetchAllDayEndReportsForDate, 
  fetchDayEndReportForAgent, 
  saveDayEndReportToDatabase, 
  dayEndEntrySignature,
  fetchPast7DaysBills,
  getLocalPast7DaysBills,
  invalidatePast7DaysCache,
  formatDuplicateClaimNotice,
  getWorkingDraftKey,
  filterEntriesCrossDateDuplicates,
  mergeDayEndEntries,
  fetchSettlementLoadsForDate,
  setSettlementLoadTarget,
  type DayEndEntry, 
  type DayEndReportSummary,
  type PastClaimantInfo,
  type SettlementLoadSummary
} from '../lib/dayEndService';
import type { DeliveryBoy } from '../lib/agentService';
import { 
  fetchBpclReport, 
  fetchAllBpclReportsForDate, 
  toggleBillsCheckedDone, 
  toggleBoyArchived,
  toggleBoyNoSupply,
  setLocalBpclReport,
  type BpclReportData, 
  type BpclBillItem 
} from '../lib/bpclReportService';
import { BpclReportModal } from '../components/BpclReportModal';
import { BpclBillsView } from '../components/BpclBillsView';
import { ExportOnlineBillsModal } from '../components/ExportOnlineBillsModal';
import { ExportPendingBillsModal } from '../components/ExportPendingBillsModal';
import { PendingClearAllModal } from '../components/PendingClearAllModal';

export type ItemEntry = DayEndEntry;

export const StaffDayEndSummary: React.FC = () => {
  const navigate = useNavigate();
  const isStaffOrManager = useMemo(() => isCurrentStaffOrManager(), []);

  // Strict Protection: Non-staff users must not access the delivery boys centralized page!
  useEffect(() => {
    let isMounted = true;
    if (!isCurrentStaffOrManager()) {
      toast.error('Restricted: Staff permission required.');
      navigate('/agent/dispatch', { replace: true });
      return;
    }

    refreshCurrentStaffPermission().then((liveStaff) => {
      if (!isMounted) return;
      if (!liveStaff) {
        toast.error('Restricted: Staff permission required.');
        navigate('/agent/dispatch', { replace: true });
      }
    });

    return () => {
      isMounted = false;
    };
  }, [navigate]);
  
  const handleBack = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      const isManager = localStorage.getItem('bgcls_role') === 'MANAGER';
      navigate(isManager ? '/manager/dashboard' : '/agent/search');
    }
  };
  
  // Date State
  const todayIso = useMemo(() => getIstDateString(), []);
  const [reportDate, setReportDate] = useState<string>(() => {
    try {
      const saved = sessionStorage.getItem('bgcls_day_end_date');
      if (saved && /^\d{4}-\d{2}-\d{2}$/.test(saved)) return saved;
    } catch (_) {}
    return todayIso;
  });
  const activeDateRef = useRef<string>(todayIso);
  const [isDayLockedState, setIsDayLockedState] = useState<boolean>(false);

  useEffect(() => {
    try {
      sessionStorage.setItem('bgcls_day_end_date', reportDate);
    } catch (_) {}
  }, [reportDate]);

  useEffect(() => {
    let mounted = true;
    void isDayLocked(reportDate).then((locked) => {
      if (mounted) setIsDayLockedState(locked);
    });
    return () => {
      mounted = false;
    };
  }, [reportDate]);

  const handleUnlockDay = async () => {
    if (!isStaffOrManager) {
      toast.error('Staff permission required to unlock a day.');
      return;
    }
    const reason = window.prompt(
      `Unlock ${reportDate} for editing?\n\nEnter a reason (required):`
    );
    if (!reason || !reason.trim()) return;

    const result = await unlockDay(reportDate, reason.trim());
    if (!result.ok) {
      toast.error(result.error || 'Could not unlock this day');
      return;
    }

    // The operator may have switched dates while the unlock was saving. Only
    // clear the banner if that same date is still on screen.
    if (reportDateRef.current !== reportDate) return;

    setIsDayLockedState(false);
    void logGodownAudit({
      action: 'DAY_UNLOCK',
      entity_type: 'day',
      settlement_date: reportDate,
      reason: reason.trim(),
      source: 'day_end',
    });
    toast.success(`${reportDate} unlocked for editing`);
  };

  // Shared inline unlock for actions on a locked past date (delete a bill,
  // edit total bills). Only staff/managers may unlock; the reason is audited.
  const ensureDayUnlockedForEdit = useCallback(
    async (actionLabel: string): Promise<boolean> => {
      const lockedNow = await isDayLocked(reportDate, { force: true });
      if (!lockedNow) return true;

      if (!isStaffOrManager) {
        toast.error('This day is locked. A staff member or manager must unlock it.');
        return false;
      }

      const reason = window.prompt(
        `${reportDate} is locked.\n\nEnter a reason to unlock it and ${actionLabel}:`
      );
      if (!reason || !reason.trim()) return false;

      const result = await unlockDay(reportDate, reason.trim());
      if (!result.ok) {
        toast.error(result.error || 'Could not unlock this day');
        return false;
      }

      if (reportDateRef.current === reportDate) {
        setIsDayLockedState(false);
        void logGodownAudit({
          action: 'DAY_UNLOCK',
          entity_type: 'day',
          settlement_date: reportDate,
          reason: reason.trim(),
          source: 'day_end',
        });
      }
      return true;
    },
    [reportDate, isStaffOrManager]
  );

  // Delivery Boys Roster State
  const [deliveryBoys, setDeliveryBoys] = useState<DeliveryBoy[]>([]);
  const [selectedBoy, setSelectedBoy] = useState<DeliveryBoy | null>(null);
  const [isBoyDropdownOpen, setIsBoyDropdownOpen] = useState<boolean>(false);
  const [boySearchQuery, setBoySearchQuery] = useState<string>('');

  // View Mode: 'ROSTER' (All delivery boys overview) vs 'SCAN' (Individual bill scanner for selected boy)
  const [activeTab, setActiveTab] = useState<'ROSTER' | 'SCAN'>(() => {
    try {
      return sessionStorage.getItem('bgcls_day_end_tab') === 'SCAN' ? 'SCAN' : 'ROSTER';
    } catch (_) {
      return 'ROSTER';
    }
  });

  useEffect(() => {
    try {
      sessionStorage.setItem('bgcls_day_end_tab', activeTab);
    } catch (_) {}
  }, [activeTab]);

  // Remember the selected boy for this date so a browser/PWA reload on resume
  // returns to the same scan list instead of the first boy in the roster.
  useEffect(() => {
    if (!selectedBoy) return;
    try {
      sessionStorage.setItem(`bgcls_day_end_boy_${reportDate}`, selectedBoy.name);
    } catch (_) {}
  }, [selectedBoy, reportDate]);

  // Opening a boy from the All Boys roster keeps the previous scroll position
  // (often far down the list). Always start a newly opened Scan view at the top.
  useEffect(() => {
    if (activeTab !== 'SCAN') return;
    const frame = window.requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeTab, selectedBoy?.name]);

  // Multi-Agent Roster Cache for selected date
  const [rosterSummaries, setRosterSummaries] = useState<Record<string, DayEndReportSummary>>({});
  const [settlementLoadsMap, setSettlementLoadsMap] = useState<Record<string, SettlementLoadSummary>>({});
  const [isLoadingRoster, setIsLoadingRoster] = useState<boolean>(true);

  // Past 7 Days Bills Cache for cross-day double-bill scam & duplicate protection
  const [past7DaysBillsMap, setPast7DaysBillsMap] = useState<Record<string, PastClaimantInfo>>(() => {
    return getLocalPast7DaysBills(todayIso);
  });

  // Active Delivery Boy's Bills state
  const [entries, setEntries] = useState<ItemEntry[]>([]);
  const [isSavingDb, setIsSavingDb] = useState<boolean>(false);
  const [lastSavedTime, setLastSavedTime] = useState<string | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState<boolean>(false);

  // BPCL AI Status Report & "Bills Checked Done" state
  const [bpclReportsMap, setBpclReportsMap] = useState<Record<string, BpclReportData>>({});
  const [isPendingClearOpen, setIsPendingClearOpen] = useState<boolean>(false);
  const [activeBpclReport, setActiveBpclReport] = useState<BpclReportData | null>(null);
  const [isBpclModalOpen, setIsBpclModalOpen] = useState<boolean>(false);
  // The boy whose BPCL report modal is open. This is deliberately separate from
  // `selectedBoy`: opening "AI Check" from the roster used to repoint
  // selectedBoy without loading that boy's bills, so the scan view could show
  // the previous boy's list under the new name.
  const [bpclModalBoy, setBpclModalBoy] = useState<DeliveryBoy | null>(null);
  const [isExportOnlineModalOpen, setIsExportOnlineModalOpen] = useState<boolean>(false);
  const [isExportPendingModalOpen, setIsExportPendingModalOpen] = useState<boolean>(false);

  // Total online bills count across all delivery boys for this date.
  // Uses AI report (bpclReportsMap) as the primary source when available.
  // Falls back to scanned bill upi_count (rosterSummaries) for boys without an AI report,
  // so the header count always reflects the true total (101 online bills).
  const totalRosterOnlineCount = useMemo(() => {
    let total = 0;
    const allNames = new Set([
      ...Object.keys(bpclReportsMap),
      ...Object.keys(rosterSummaries),
    ]);
    allNames.forEach((normName) => {
      const bpclRep = bpclReportsMap[normName];
      if (bpclRep) {
        total += bpclRep.online_bills?.length || 0;
      } else {
        total += rosterSummaries[normName]?.upi_count || 0;
      }
    });
    return total;
  }, [bpclReportsMap, rosterSummaries]);

  // Total pending bills count across all delivery boys for this date
  const totalRosterPendingCount = useMemo(() => {
    return Object.values(bpclReportsMap).reduce((acc, rep) => {
      return acc + (rep?.pending_bills?.length || 0);
    }, 0);
  }, [bpclReportsMap]);

  // Floating Action Dock Minimized state
  const [isFloatingDockMinimized, setIsFloatingDockMinimized] = useState<boolean>(false);

  // Archived Delivery Boys State for selected date (moved to downside totally)
  const [archivedBoyNames, setArchivedBoyNames] = useState<Set<string>>(() => {
    try {
      const stored = localStorage.getItem(`bgcls_archived_boys_${todayIso}`);
      return stored ? new Set(JSON.parse(stored)) : new Set();
    } catch {
      return new Set();
    }
  });

  // No Supply Delivery Boys State for selected date (did not go for delivery, moved to downside)
  const [noSupplyBoyNames, setNoSupplyBoyNames] = useState<Set<string>>(() => {
    try {
      const stored = localStorage.getItem(`bgcls_no_supply_boys_${todayIso}`);
      return stored ? new Set(JSON.parse(stored)) : new Set();
    } catch {
      return new Set();
    }
  });

  const [isArchivedCollapsed, setIsArchivedCollapsed] = useState<boolean>(false);
  const [isNoSupplyCollapsed, setIsNoSupplyCollapsed] = useState<boolean>(false);

  // Names whose archive / no-supply status the user is currently saving. The
  // cloud reconciliation below must not override an in-flight optimistic change
  // with the previous cloud value.
  const pendingStatusRef = useRef<Set<string>>(new Set());

  // Date for which the BPCL map has actually finished loading. Used to safely
  // treat the cloud map as authoritative and drop local flags that have no
  // backing report (e.g. copied from another date by the old date-change bug).
  const bpclMapDateRef = useRef<string | null>(null);

  // Throttle forced BPCL count refreshes (foreground/reconnect) so the roster
  // stays current without re-downloading the small view on every tap.
  const lastBpclRefreshAtRef = useRef(0);

  // Sync archivedBoyNames and noSupplyBoyNames when reportDate changes or bpclReportsMap is fetched
  useEffect(() => {
    try {
      const storedArchived = localStorage.getItem(`bgcls_archived_boys_${reportDate}`);
      const baseArchived = storedArchived ? new Set<string>(JSON.parse(storedArchived)) : new Set<string>();

      const storedNoSupply = localStorage.getItem(`bgcls_no_supply_boys_${reportDate}`);
      const baseNoSupply = storedNoSupply ? new Set<string>(JSON.parse(storedNoSupply)) : new Set<string>();

      Object.entries(bpclReportsMap).forEach(([normName, rep]) => {
        if (!rep) return;

        // CRITICAL: only apply reports belonging to the visible date. On a date
        // switch this map still holds the previous day's reports until the new
        // roster finishes loading; applying them copied yesterday's archive /
        // no-supply flags into the new date's local storage (a local-only
        // change, because no database write was made).
        if (String(rep.report_date || '') !== reportDate) return;

        // Never override a status that is being saved right now.
        if (pendingStatusRef.current.has(normName)) return;

        // The cloud report is authoritative once it carries an explicit flag.
        // Previously only `true` was applied, so unarchiving on another device
        // could never remove this device's cached flag.
        if (rep.archived === true) {
          baseArchived.add(normName);
          baseNoSupply.delete(normName);
        } else if (rep.archived === false) {
          baseArchived.delete(normName);
        }

        if (rep.no_supply === true) {
          baseNoSupply.add(normName);
          baseArchived.delete(normName);
        } else if (rep.no_supply === false) {
          baseNoSupply.delete(normName);
        }
      });

      // Any delivery boy who has bills recorded cannot be "no supply".
      // Only consider summaries for the visible date.
      Object.entries(rosterSummaries).forEach(([normName, sum]) => {
        if (!sum) return;
        if (sum.report_date && sum.report_date !== reportDate) return;
        if (pendingStatusRef.current.has(normName)) return;
        if (sum.total_deliveries > 0) {
          baseNoSupply.delete(normName);
        }
      });

      // Self-heal stale local flags: once this date's cloud map has loaded, a
      // name with no report for this date cannot legitimately be archived or
      // "no supply" (every successful toggle creates that date's report). Such
      // entries are leftovers copied from another date by the old bug.
      const cloudMapLoaded =
        bpclMapDateRef.current === reportDate &&
        (Object.keys(bpclReportsMap).length > 0 || navigator.onLine);

      if (cloudMapLoaded) {
        // The current date's reports are authoritative. A name is archived /
        // no-supply ONLY when that date's report explicitly says so — every
        // successful toggle writes the flag into the report. Anything else is a
        // stale local flag (typically copied from another date by the old bug).
        Array.from(baseArchived).forEach((name) => {
          if (pendingStatusRef.current.has(name)) return;
          const rep = bpclReportsMap[name];
          const belongsToDate = rep && String(rep.report_date || '') === reportDate;
          if (!belongsToDate || rep.archived !== true) {
            baseArchived.delete(name);
          }
        });
        Array.from(baseNoSupply).forEach((name) => {
          if (pendingStatusRef.current.has(name)) return;
          const rep = bpclReportsMap[name];
          const belongsToDate = rep && String(rep.report_date || '') === reportDate;
          if (!belongsToDate || rep.no_supply !== true) {
            baseNoSupply.delete(name);
          }
        });
      }

      // Persist the reconciled sets so a reload does not briefly show a stale
      // downside status before the cloud map is applied.
      try {
        localStorage.setItem(
          `bgcls_archived_boys_${reportDate}`,
          JSON.stringify(Array.from(baseArchived))
        );
        localStorage.setItem(
          `bgcls_no_supply_boys_${reportDate}`,
          JSON.stringify(Array.from(baseNoSupply))
        );
      } catch (_) {}

      setArchivedBoyNames(baseArchived);
      setNoSupplyBoyNames(baseNoSupply);
    } catch (_) {}
  }, [reportDate, bpclReportsMap, rosterSummaries]);

  // Persist both downside status sets atomically. Used for optimistic updates
  // and to roll back the UI when the database write fails.
  //
  // `dateStr` binds the write to the date the toggle was made on: if the user
  // switched dates while the database call was in flight, the rollback must
  // update that old date's key and must NOT touch the date now on screen.
  const persistBoyStatusSets = (
    archived: Set<string>,
    noSupply: Set<string>,
    dateStr: string = reportDate
  ) => {
    try {
      localStorage.setItem(
        `bgcls_archived_boys_${dateStr}`,
        JSON.stringify(Array.from(archived))
      );
      localStorage.setItem(
        `bgcls_no_supply_boys_${dateStr}`,
        JSON.stringify(Array.from(noSupply))
      );
    } catch (_) {}

    if (reportDateRef.current !== dateStr) return;
    setArchivedBoyNames(new Set(archived));
    setNoSupplyBoyNames(new Set(noSupply));
  };

  // 1-Click Toggle for Delivery Boy Archive
  const handleToggleArchive = async (boyName: string, boyId?: string, forceStatus?: boolean) => {
    const norm = boyName.trim().toUpperCase();

    // Ignore a second tap while the first archive write is still in flight.
    // Without this, two rapid taps could write archive=false after archive=true
    // and leave this device showing the opposite of the database.
    if (pendingStatusRef.current.has(norm)) return;

    const prevArchived = new Set(archivedBoyNames);
    const prevNoSupply = new Set(noSupplyBoyNames);
    const isCurrentlyArchived = prevArchived.has(norm);
    const nextStatus = forceStatus !== undefined ? forceStatus : !isCurrentlyArchived;

    // Mark the pending write BEFORE the optimistic update so the cloud
    // reconciliation effect cannot revert the new status mid-save. No-supply
    // already did this; archive did not, which is why an archived boy could
    // briefly jump back into the active roster.
    pendingStatusRef.current.add(norm);

    // 1. Instant local reactive update
    setArchivedBoyNames((prev) => {
      const next = new Set(prev);
      if (nextStatus) {
        next.add(norm);
      } else {
        next.delete(norm);
      }
      try {
        localStorage.setItem(`bgcls_archived_boys_${reportDate}`, JSON.stringify(Array.from(next)));
      } catch (_) {}
      return next;
    });

    if (nextStatus) {
      // Clear no-supply if archiving
      setNoSupplyBoyNames((prev) => {
        if (!prev.has(norm)) return prev;
        const next = new Set(prev);
        next.delete(norm);
        try {
          localStorage.setItem(`bgcls_no_supply_boys_${reportDate}`, JSON.stringify(Array.from(next)));
        } catch (_) {}
        return next;
      });
    }

    // 2. Persist to cloud. Only announce success if the DB write really worked.
    let saved = false;
    try {
      saved = await toggleBoyArchived(reportDate, boyName, boyId, nextStatus);
    } catch (err) {
      console.warn('Could not persist archive status to cloud:', err);
    }

    if (!saved) {
      // Undo the optimistic UI so this device cannot show a status the
      // database (and therefore other devices) never received. Roll back only
      // THIS boy: restoring the whole captured set could undo a successful
      // concurrent archive toggle for another boy.
      if (reportDateRef.current === reportDate) {
        setArchivedBoyNames((prev) => {
          const next = new Set(prev);
          if (prevArchived.has(norm)) next.add(norm);
          else next.delete(norm);
          try {
            localStorage.setItem(
              `bgcls_archived_boys_${reportDate}`,
              JSON.stringify(Array.from(next))
            );
          } catch (_) {}
          return next;
        });
        setNoSupplyBoyNames((prev) => {
          const next = new Set(prev);
          if (prevNoSupply.has(norm)) next.add(norm);
          else next.delete(norm);
          try {
            localStorage.setItem(
              `bgcls_no_supply_boys_${reportDate}`,
              JSON.stringify(Array.from(next))
            );
          } catch (_) {}
          return next;
        });
      } else {
        persistBoyStatusSets(prevArchived, prevNoSupply, reportDate);
      }
      toast.error(`Could not save archive status for ${boyName} to the database. Please retry.`, {
        id: `archive-${norm}`,
      });
    } else {
      toast.success(
        nextStatus ? `📦 Archived ${boyName}! Moved to downside.` : `↩️ Restored ${boyName} to Active Roster.`,
        { id: `archive-${norm}` }
      );
    }

    // 3. Reconcile with the database (also after a failed write).
    try {
      const updated = await fetchAllBpclReportsForDate(reportDate, { force: true });
      // The user may have switched dates while the save was in flight. Never
      // put this date's map on screen for another date.
      if (reportDateRef.current === reportDate) {
        setBpclReportsMap(updated);
        if (selectedBoyRef.current?.name.trim().toUpperCase() === norm) {
          setActiveBpclReport(updated[norm] || null);
        }
      }
    } catch (err) {
      console.warn('Could not refresh BPCL status after archive toggle:', err);
    } finally {
      pendingStatusRef.current.delete(norm);
    }
  };

  // 1-Click Toggle for Delivery Boy "No Supply Today"
  const handleToggleNoSupply = async (boyName: string, boyId?: string, forceStatus?: boolean) => {
    const norm = boyName.trim().toUpperCase();
    // A boy with bills already recorded (cloud roster OR the list currently in
    // memory) cannot be "no supply". Checking only the roster missed bills that
    // were just scanned and not yet merged into the roster snapshot.
    const boyHasBills =
      (rosterSummaries[norm]?.total_deliveries ?? 0) > 0 ||
      (selectedBoyRef.current?.name.trim().toUpperCase() === norm &&
        entriesRef.current.length > 0);
    const prevArchived = new Set(archivedBoyNames);
    const prevNoSupply = new Set(noSupplyBoyNames);
    const isCurrentlyNoSupply = prevNoSupply.has(norm);
    const nextStatus = forceStatus !== undefined ? forceStatus : !isCurrentlyNoSupply;

    if (nextStatus && boyHasBills) {
      toast.error(`Cannot mark ${boyName} as No Supply because bills are already recorded!`, { id: `nosupply-${norm}` });
      return;
    }

    // Ignore a second tap while the first write is in flight.
    if (pendingStatusRef.current.has(norm)) return;
    pendingStatusRef.current.add(norm);

    // 1. Instant local reactive update
    setNoSupplyBoyNames((prev) => {
      const next = new Set(prev);
      if (nextStatus) {
        next.add(norm);
      } else {
        next.delete(norm);
      }
      try {
        localStorage.setItem(`bgcls_no_supply_boys_${reportDate}`, JSON.stringify(Array.from(next)));
      } catch (_) {}
      return next;
    });

    if (nextStatus) {
      // Clear archive if marking no-supply
      setArchivedBoyNames((prev) => {
        if (!prev.has(norm)) return prev;
        const next = new Set(prev);
        next.delete(norm);
        try {
          localStorage.setItem(`bgcls_archived_boys_${reportDate}`, JSON.stringify(Array.from(next)));
        } catch (_) {}
        return next;
      });
    }

    // 2. Persist to cloud. Only announce success if the DB write really worked.
    let saved = false;
    try {
      saved = await toggleBoyNoSupply(reportDate, boyName, boyId, nextStatus);
    } catch (err) {
      console.warn('Could not persist no supply status to cloud:', err);
    }

    if (!saved) {
      // Roll back only this boy so a concurrent successful toggle for another
      // boy is not undone by this failed save.
      if (reportDateRef.current === reportDate) {
        setNoSupplyBoyNames((prev) => {
          const next = new Set(prev);
          if (prevNoSupply.has(norm)) next.add(norm);
          else next.delete(norm);
          try {
            localStorage.setItem(
              `bgcls_no_supply_boys_${reportDate}`,
              JSON.stringify(Array.from(next))
            );
          } catch (_) {}
          return next;
        });
        setArchivedBoyNames((prev) => {
          const next = new Set(prev);
          if (prevArchived.has(norm)) next.add(norm);
          else next.delete(norm);
          try {
            localStorage.setItem(
              `bgcls_archived_boys_${reportDate}`,
              JSON.stringify(Array.from(next))
            );
          } catch (_) {}
          return next;
        });
      } else {
        persistBoyStatusSets(prevArchived, prevNoSupply, reportDate);
      }
      toast.error(`Could not save No Supply status for ${boyName} to the database. Please retry.`, {
        id: `nosupply-${norm}`,
      });
    } else {
      toast.success(
        nextStatus ? `🚫 Marked ${boyName} as No Supply Today! Moved to downside.` : `↩️ Restored ${boyName} to Active Roster.`,
        { id: `nosupply-${norm}` }
      );
    }

    // 3. Reconcile with the database (also after a failed write).
    try {
      const updated = await fetchAllBpclReportsForDate(reportDate, { force: true });
      if (reportDateRef.current === reportDate) {
        setBpclReportsMap(updated);
        if (selectedBoyRef.current?.name.trim().toUpperCase() === norm) {
          setActiveBpclReport(updated[norm] || null);
        }
      }
    } catch (err) {
      console.warn('Could not refresh BPCL status after no-supply toggle:', err);
    } finally {
      pendingStatusRef.current.delete(norm);
    }
  };

  const isCurrentBoyArchived = useMemo(() => {
    if (!selectedBoy) return false;
    return archivedBoyNames.has(selectedBoy.name.trim().toUpperCase());
  }, [selectedBoy, archivedBoyNames]);

  const isCurrentBoyHasBills = useMemo(() => {
    if (!selectedBoy) return false;
    const norm = selectedBoy.name.trim().toUpperCase();
    return entries.length > 0 || ((rosterSummaries[norm]?.total_deliveries ?? 0) > 0);
  }, [selectedBoy, entries.length, rosterSummaries]);

  const isCurrentBoyNoSupply = useMemo(() => {
    if (!selectedBoy) return false;
    if (isCurrentBoyHasBills) return false;
    return noSupplyBoyNames.has(selectedBoy.name.trim().toUpperCase());
  }, [selectedBoy, noSupplyBoyNames, isCurrentBoyHasBills]);

  // Morning load + online reconciliation for the boy currently open in the
  // scanner: e.g. 45/46 bills and 11/11 online.
  const selectedBoyLoad = useMemo(() => {
    if (!selectedBoy) return 0;
    const norm = selectedBoy.name.trim().toUpperCase();
    const info = settlementLoadsMap[norm];
    const target = Number(info?.load_target ?? 0);
    if (target > 0) return target;
    return Number(info?.supplied_cylinders || 0);
  }, [selectedBoy, settlementLoadsMap]);

  const selectedOnlineStats = useMemo(() => {
    if (!selectedBoy || !activeBpclReport) return { delivered: 0, total: 0 };
    // Guard against a stale report from the previously selected boy.
    const reportName = String(activeBpclReport.agent_name || '').trim().toUpperCase();
    if (reportName && reportName !== selectedBoy.name.trim().toUpperCase()) {
      return { delivered: 0, total: 0 };
    }
    const onlineBills = activeBpclReport.online_bills || [];
    const total = onlineBills.length;
    if (total === 0) return { delivered: 0, total: 0 };
    const onlineNumbers = new Set(onlineBills.map((bill) => numberKey(bill.consumer_number)));
    const delivered = entries.filter((entry) =>
      onlineNumbers.has(numberKey(entry.consumer_number))
    ).length;
    return { delivered: Math.min(delivered, total), total };
  }, [activeBpclReport, entries, selectedBoy]);

  const activeBoys = useMemo(() => {
    return deliveryBoys.filter((boy) => {
      const norm = boy.name.trim().toUpperCase();
      const isArchived = archivedBoyNames.has(norm);
      const boyHasBills = (rosterSummaries[norm]?.total_deliveries ?? 0) > 0;
      const isNoSupply = noSupplyBoyNames.has(norm) && !boyHasBills;
      return !isArchived && !isNoSupply;
    });
  }, [deliveryBoys, archivedBoyNames, noSupplyBoyNames, rosterSummaries]);

  const archivedBoys = useMemo(() => {
    return deliveryBoys.filter((boy) => {
      const norm = boy.name.trim().toUpperCase();
      const boyHasBills = (rosterSummaries[norm]?.total_deliveries ?? 0) > 0;
      // No-supply boys have their own section; never list them twice.
      const isNoSupply = noSupplyBoyNames.has(norm) && !boyHasBills;
      const isArchived = archivedBoyNames.has(norm) && !isNoSupply;
      return isArchived;
    });
  }, [deliveryBoys, archivedBoyNames, noSupplyBoyNames, rosterSummaries]);

  const noSupplyBoys = useMemo(() => {
    return deliveryBoys.filter((boy) => {
      const norm = boy.name.trim().toUpperCase();
      const boyHasBills = (rosterSummaries[norm]?.total_deliveries ?? 0) > 0;
      const isNoSupply = noSupplyBoyNames.has(norm) && !boyHasBills;
      return isNoSupply;
    });
  }, [deliveryBoys, noSupplyBoyNames, rosterSummaries]);

  const totalDownsideCount = archivedBoys.length + noSupplyBoys.length;

  // Serial Number (#1..#17) for active selected delivery boy
  const selectedBoyIndex = useMemo(() => {
    if (!selectedBoy) return null;
    const idx = deliveryBoys.findIndex((b) => b.name === selectedBoy.name || b.id === selectedBoy.id);
    return idx !== -1 ? idx + 1 : null;
  }, [selectedBoy, deliveryBoys]);

  // Synchronous State Refs for Lifecycle Flush (survives app switching & tab kill)
  const entriesRef = useRef<ItemEntry[]>(entries);
  entriesRef.current = entries;
  const selectedBoyRef = useRef<DeliveryBoy | null>(selectedBoy);
  selectedBoyRef.current = selectedBoy;
  // Set when a saved/agent boy must be loaded once after initialization.
  const needsScanRestoreRef = useRef(false);
  const reportDateRef = useRef<string>(reportDate);
  reportDateRef.current = reportDate;
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Last list content successfully written to the cloud for this (date, boy).
  // Used to skip redundant autosaves for content-identical arrays (realtime
  // merges) and, importantly, to stop a merge-mode autosave from resurrecting a
  // bill that was just deleted with a replace-mode save.
  const lastSavedSignatureRef = useRef<{ date: string; agent: string; signature: string } | null>(null);
  // Set while an explicit replace-mode write (delete / clear) is in flight.
  // The debounced merge autosave waits for it so it cannot re-add a bill from
  // the stale cloud copy while the delete is still saving.
  const explicitWritePromiseRef = useRef<Promise<unknown> | null>(null);
  // Monotonic counter bumped whenever a delete/clear starts. A list read that
  // began before the bump must not claim its (pre-write) snapshot, even if the
  // write finished while the read was still filtering the rows.
  const explicitWriteSeqRef = useRef(0);
  // Set when a list load had to be abandoned because a delete/clear started
  // while its cloud read was in flight. The write's finally block reloads the
  // visible boy so the stale read cannot resurrect the deleted bill.
  const reloadAfterExplicitRef = useRef(false);
  const activeBoyIdentityRef = useRef<string | null>(selectedBoy ? selectedBoy.name.trim().toUpperCase() : null);
  // Which (date, delivery boy) the in-memory entries actually belong to.
  // Every draft/cloud write must match this context; otherwise switching the
  // date while bills are still in state would copy the previous day's bills
  // into the new day (the double-bill contamination bug).
  const entriesContextRef = useRef<{ date: string; agent: string } | null>(null);
  const hasUnsavedChangesRef = useRef<boolean>(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  const activeTabRef = useRef<'ROSTER' | 'SCAN'>(activeTab);
  activeTabRef.current = activeTab;
  const sessionClientIdRef = useRef<string>(Math.random().toString(36).substring(2) + Date.now().toString(36));

  // Anti-Fraud / Double-Bill Scam Detection:
  // Map of consumer_number -> PastClaimantInfo
  // Checks all bills submitted in the PRECEDING 7 DAYS (by same or other boys) PLUS bills submitted TODAY by OTHER boys!
  const crossAgentClaimedMap = useMemo(() => {
    const map: Record<string, PastClaimantInfo> = {};

    const currentAgentName = selectedBoy ? selectedBoy.name.trim().toUpperCase() : '';
    const currentAgentId = selectedBoy ? selectedBoy.id : '';

    // 1. Populate from preceding 7 days bills (flags same boy or other boys!)
    if (past7DaysBillsMap) {
      Object.entries(past7DaysBillsMap).forEach(([cleanCons, pastInfo]) => {
        // Re-key here too: cached maps written by older builds may still hold
        // raw numbers ("0117231569") and must not miss the scanner's normalized
        // lookup ("117231569").
        const key = numberKey(cleanCons);
        if (!key) return;
        const pastAgentName = (pastInfo.agentName || '').trim().toUpperCase();
        const isSame = pastAgentName === currentAgentName;
        map[key] = {
          ...pastInfo,
          isPast7Days: true,
          isSameAgent: isSame,
        };
      });
    }

    // 2. Check bills already submitted TODAY by OTHER delivery boys
    if (rosterSummaries) {
      Object.values(rosterSummaries).forEach((report) => {
        // Never let a stale roster from the previous date mark bills on this
        // date as scams during a date switch.
        if (report.report_date && report.report_date !== reportDate) return;
        const reportAgentName = (report.agent_name || '').trim().toUpperCase();
        const reportAgentId = report.agent_id || '';

        // Skip current active delivery boy for today's entries
        if (reportAgentName === currentAgentName || (currentAgentId && reportAgentId === currentAgentId)) {
          return;
        }

        if (Array.isArray(report.entries)) {
          report.entries.forEach((entry) => {
            const key = numberKey(entry.consumer_number);
            if (key) {
              map[key] = {
                agentName: report.agent_name,
                agentId: report.agent_id,
                date: report.report_date,
                consumerName: entry.consumer_name,
                isPast7Days: false,
                isSameAgent: false,
              };
            }
          });
        }
      });
    }

    return map;
  }, [rosterSummaries, past7DaysBillsMap, selectedBoy, reportDate]);

  // Stable refs so the bill loader is not recreated whenever the anti-fraud map
  // or roster refreshes. Recreating it used to re-run the load effect and replace
  // the in-memory list mid-scan, which silently dropped the newest bills.
  const crossAgentClaimedMapRef = useRef(crossAgentClaimedMap);
  crossAgentClaimedMapRef.current = crossAgentClaimedMap;

  // Count how many bills in the current list are double-bills from other delivery boys
  const duplicateScamCount = useMemo(() => {
    // The live claim map is authoritative. A stored `duplicate_of_agent` can be
    // stale after the source bill is deleted, so it must not drive the alert.
    return entries.filter((e) => !!crossAgentClaimedMap[numberKey(e.consumer_number)]).length;
  }, [entries, crossAgentClaimedMap]);

  // Global duplicate scam map across ALL delivery boys for the active date
  // consumer_number -> list of { agentName: string, reportDate: string, scannedAt?: string, duplicateOfAgent?: string, reportUpdatedAt?: string }
  const globalDuplicateBillsMap = useMemo(() => {
    const billOccurrences: Record<
      string,
      { agentName: string; reportDate: string; scannedAt?: string; duplicateOfAgent?: string; reportUpdatedAt?: string }[]
    > = {};

    Object.values(rosterSummaries).forEach((report) => {
      if (report.report_date && report.report_date !== reportDate) return;
      const agentName = report.agent_name || '';
      if (Array.isArray(report.entries)) {
        report.entries.forEach((entry) => {
          if (entry.consumer_number) {
            const clean = numberKey(entry.consumer_number);
            if (!clean) return;
            if (!billOccurrences[clean]) {
              billOccurrences[clean] = [];
            }
            if (!billOccurrences[clean].some((o) => o.agentName.trim().toUpperCase() === agentName.trim().toUpperCase())) {
              billOccurrences[clean].push({
                agentName,
                reportDate: report.report_date,
                scannedAt: entry.scanned_at,
                duplicateOfAgent: crossAgentClaimedMap[clean]?.agentName,
                reportUpdatedAt: report.updated_at,
              });
            }
          }
        });
      }
    });

    return billOccurrences;
  }, [rosterSummaries, reportDate, crossAgentClaimedMap]);

  // Compute duplicate scam statistics per delivery boy for the roster view
  // Correctly attributes scam count ONLY to the secondary / duplicate submitters (not the original legitimate boy)
  const boyScamStats = useMemo(() => {
    const stats: Record<string, { scamCount: number; duplicateWith: string[] }> = {};

    deliveryBoys.forEach((boy) => {
      const normName = boy.name.trim().toUpperCase();
      const summary = rosterSummaries[normName];
      // Ignore a summary from another date (stale state during a date switch).
      if (!summary || (summary.report_date && summary.report_date !== reportDate)) return;
      let count = 0;
      const dupWithSet = new Set<string>();

      if (summary && Array.isArray(summary.entries)) {
        summary.entries.forEach((entry) => {
          const clean = numberKey(entry.consumer_number);
          if (!clean) return;

          // 1. Check if this bill was already submitted in the last 7 days!
          const pastClaim = past7DaysBillsMap ? past7DaysBillsMap[clean] : undefined;
          if (pastClaim) {
            count++;
            const notice = formatDuplicateClaimNotice({
              agentName: pastClaim.agentName,
              date: pastClaim.date,
              isSameAgent: pastClaim.agentName.trim().toUpperCase() === normName,
            }, reportDate);
            dupWithSet.add(notice.shortNotice);
            return;
          }

          const occurrences = globalDuplicateBillsMap[clean] || [];
          const otherOccurrences = occurrences.filter(
            (o) => o.agentName.trim().toUpperCase() !== normName
          );
          // A stored duplicate flag is only valid while the claim still exists
          // in the live past-7-days map. After a delete it must stop counting.
          const livePastClaim = past7DaysBillsMap ? past7DaysBillsMap[clean] : undefined;

          if (otherOccurrences.length > 0 || (entry.duplicate_of_agent && livePastClaim)) {
            // 2. If the live past claim still exists, this entry is a scam duplicate.
            if (entry.duplicate_of_agent && livePastClaim) {
              count++;
              dupWithSet.add(entry.duplicate_of_agent);
              return;
            }

            // 3. If another delivery boy explicitly marked this bill as duplicate of THIS boy,
            // then THIS boy is the original legitimate submitter!
            const isVictimOfDuplicate = otherOccurrences.some(
              (o) => o.duplicateOfAgent && o.duplicateOfAgent.trim().toUpperCase() === normName
            );
            if (isVictimOfDuplicate) {
              return;
            }

            // 4. Fallback: Check who submitted it first chronologically
            const sorted = [...occurrences].sort((a, b) => {
              const tA = a.scannedAt ? new Date(a.scannedAt).getTime() : (a.reportUpdatedAt ? new Date(a.reportUpdatedAt).getTime() : 0);
              const tB = b.scannedAt ? new Date(b.scannedAt).getTime() : (b.reportUpdatedAt ? new Date(b.reportUpdatedAt).getTime() : 0);
              return tA - tB;
            });

            // The earliest occurrence is the original submitter!
            const original = sorted[0];
            if (original && original.agentName.trim().toUpperCase() !== normName) {
              // This boy is NOT the original submitter, so this is a duplicate scam submission!
              count++;
              dupWithSet.add(original.agentName);
            }
          }
        });
      }

      stats[normName] = {
        scamCount: count,
        duplicateWith: Array.from(dupWithSet),
      };
    });

    return stats;
  }, [deliveryBoys, rosterSummaries, past7DaysBillsMap, globalDuplicateBillsMap, reportDate]);

  // Total scam bills detected across all delivery boys on this date
  const totalRosterScamsCount = useMemo(() => {
    return Object.values(boyScamStats).reduce((acc, curr) => acc + curr.scamCount, 0);
  }, [boyScamStats]);

  // Input states
  const [rawInput, setRawInput] = useState<string>('');
  const [singleInput, setSingleInput] = useState<string>('');
  const [inputMode, setInputMode] = useState<'single' | 'bulk'>('single');
  const [isLiveScannerOpen, setIsLiveScannerOpen] = useState<boolean>(false);
  // Read by background sync/load effects so they never replace the bill list
  // while the camera scanner is open.
  const isLiveScannerOpenRef = useRef(isLiveScannerOpen);
  isLiveScannerOpenRef.current = isLiveScannerOpen;
  // Which (date, delivery boy) the open scanner belongs to. A slow OCR result
  // can arrive after the operator closes the camera and switches boy; that bill
  // must never be added to the new boy's list.
  const scannerOwnerRef = useRef<{ date: string; agent: string } | null>(null);
  useEffect(() => {
    if (!isLiveScannerOpen) return;
    scannerOwnerRef.current = {
      date: reportDateRef.current,
      agent: selectedBoyRef.current?.name.trim().toUpperCase() || '',
    };
  }, [isLiveScannerOpen]);
  const [isProcessing, setIsProcessing] = useState<boolean>(false);

  // In-List Search & Filter
  const [listSearchQuery, setListSearchQuery] = useState<string>('');
  const [listFilterTab, setListFilterTab] = useState<'ALL' | 'UNVERIFIED'>('ALL');

  // Search auto-complete
  const [suggestions, setSuggestions] = useState<Consumer[]>([]);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [showSuggestions, setShowSuggestions] = useState<boolean>(false);
  const [searchMessage, setSearchMessage] = useState<string>('');
  // Separate search fields: consumer number and mobile number.
  const [searchField, setSearchField] = useState<'consumer' | 'mobile'>('consumer');
  const searchContainerRef = useRef<HTMLDivElement>(null);

  // Supervisor Contact (Optional WhatsApp share)
  const [supervisorPhone] = useState<string>(() => localStorage.getItem('bgcls_supervisor_phone') || '917337487571');
  const [copiedCsv, setCopiedCsv] = useState<boolean>(false);
  const [copiedAllCsv, setCopiedAllCsv] = useState<boolean>(false);

  // 1. Initial Load: Fetch Delivery Boys and Managers
  useEffect(() => {
    const initialize = async () => {
      try {
        const boys = await getDayEndDeliveryBoys();
        setDeliveryBoys(boys);

        // Determine initially selected delivery boy
        const currentAgentId = localStorage.getItem('bgcls_agent_id');
        const currentAgentName = localStorage.getItem('bgcls_remember_username') || '';

        let defaultBoy: DeliveryBoy | undefined;
        let restoredSavedBoy = false;

        // Prefer the boy the operator was scanning before the app was reloaded.
        try {
          const savedBoyName = sessionStorage.getItem(`bgcls_day_end_boy_${reportDate}`) || '';
          if (savedBoyName) {
            defaultBoy = boys.find(
              (b) => b.name.trim().toUpperCase() === savedBoyName.trim().toUpperCase()
            );
            restoredSavedBoy = Boolean(defaultBoy);
          }
        } catch (_) {}

        if (!defaultBoy && currentAgentId) {
          defaultBoy = boys.find((b) => b.id === currentAgentId);
        }
        if (!defaultBoy && currentAgentName) {
          defaultBoy = boys.find((b) => b.name.toLowerCase() === currentAgentName.toLowerCase() || b.username.toLowerCase() === currentAgentName.toLowerCase());
        }
        if (!defaultBoy && boys.length > 0) {
          defaultBoy = boys[0];
        }

        if (defaultBoy) {
          setSelectedBoy(defaultBoy);
          if (restoredSavedBoy || !isStaffOrManager) {
            needsScanRestoreRef.current = true;
          }
        }

        // If user is a delivery boy (not staff/manager), open directly into Scan mode
        if (!isStaffOrManager) {
          setActiveTab('SCAN');
        }
      } catch (err) {
        console.error('Initialization error:', err);
      }
    };

    initialize();
  }, [isStaffOrManager]);

  // 2. Fetch Roster Summaries, BPCL AI Reports & Past 7 Days Bills for active date
  const loadRosterData = useCallback(async (dateStr: string, isSilent: boolean = false, forceBpcl = false) => {
    if (!isSilent) {
      setIsLoadingRoster(true);
    }
    try {
      const [summaries, bpclMap, past7DaysMap, loads] = await Promise.all([
        fetchAllDayEndReportsForDate(dateStr),
        fetchAllBpclReportsForDate(dateStr, { force: forceBpcl }),
        fetchPast7DaysBills(dateStr),
        fetchSettlementLoadsForDate(dateStr),
      ]);
      // A slower request for the previous date must never overwrite the maps of
      // the date the user is now viewing (that could restore old archive /
      // no-supply flags and old bills).
      if (reportDateRef.current !== dateStr) return;
      bpclMapDateRef.current = dateStr;
      setRosterSummaries(summaries);
      setSettlementLoadsMap(loads || {});
      setBpclReportsMap(bpclMap);
      setPast7DaysBillsMap(past7DaysMap);
      if (selectedBoyRef.current) {
        const norm = selectedBoyRef.current.name.trim().toUpperCase();
        setActiveBpclReport(bpclMap[norm] || null);
      }
    } catch (err) {
      console.warn('Failed to load roster summaries:', err);
    } finally {
      // A stale request for the previous date must not hide the loading state
      // of the date the user is now viewing.
      if (!isSilent && reportDateRef.current === dateStr) {
        setIsLoadingRoster(false);
      }
    }
  }, []);

  /**
   * Refresh only the BPCL status map (pending/online counts, archive flags).
   * A realtime broadcast can be missed while a mobile browser suspends the
   * socket, so this runs on every foreground return and on reconnect.
   */
  const refreshBpclCounts = useCallback(async () => {
    const now = Date.now();
    if (now - lastBpclRefreshAtRef.current < 30_000) return;
    lastBpclRefreshAtRef.current = now;
    const dateStr = reportDateRef.current;
    try {
      const map = await fetchAllBpclReportsForDate(dateStr, { force: true });
      if (reportDateRef.current !== dateStr) return;
      bpclMapDateRef.current = dateStr;
      setBpclReportsMap(map);
      const selectedNorm = selectedBoyRef.current?.name.trim().toUpperCase();
      if (selectedNorm) setActiveBpclReport(map[selectedNorm] || null);
    } catch (err) {
      console.warn('Failed to refresh BPCL counts:', err);
    }
  }, []);

  // A settlement row changed (Staff Book load/cash edit). Only the small load
  // summary is needed for the roster — do not re-download the day-end entries,
  // BPCL notes and past-7-days notes for every change.
  useEffect(() => {
    loadRosterData(reportDate);
  }, [reportDate, loadRosterData]);

  // Write-Ahead Engine: Immediately writes to local storage (0ms) and auto-saves to database (debounced 800ms)
  const triggerAutoSave = useCallback((updatedEntries: ItemEntry[], boy: DeliveryBoy, dateStr: string) => {
    const normName = boy.name.trim().toUpperCase();

    // Ownership guard: never write a list that was loaded for a different
    // (date, delivery boy). This is the last line of defence against a date
    // switch copying one day's bills into the next day's report.
    const owner = entriesContextRef.current;
    if (!owner || owner.date !== dateStr || owner.agent !== normName) {
      return;
    }

    const draftKey = getWorkingDraftKey(dateStr, normName);

    // 1. Synchronously persist to localStorage draft immediately (survives app switches)
    try {
      localStorage.setItem(draftKey, JSON.stringify({
        entries: updatedEntries,
        timestamp: Date.now(),
        date: dateStr,
        agent: normName,
      }));
    } catch (_) {}

    // 2. Debounced background auto-save to database
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
    }

    autoSaveTimerRef.current = setTimeout(async () => {
      // Re-check ownership at fire time: the user may have switched date/boy
      // while the debounce was pending.
      const firedOwner = entriesContextRef.current;
      if (!firedOwner || firedOwner.date !== dateStr || firedOwner.agent !== normName) {
        return;
      }
      try {
        const result = await saveDayEndReportToDatabase({
          report_date: dateStr,
          agent_id: boy.id,
          agent_name: boy.name,
          entries: updatedEntries as any,
          supervisor_phone: supervisorPhone,
          sender_session_id: sessionClientIdRef.current,
        });
        if (!result.success) {
          console.warn('Auto-save failed:', result.error);
          if (/locked/i.test(result.error || '')) {
            toast.error(
              result.error ||
                'This day is locked. Unlock it before adding bills.',
              { id: 'locked-day-autosave' }
            );
          }
          return;
        }

        // Do not clear the unsaved flag or the draft if newer bills arrived
        // while this save was in flight; the main autosave effect owns those.
        const ownerNow = entriesContextRef.current;
        if (!ownerNow || ownerNow.date !== dateStr || ownerNow.agent !== normName) {
          return;
        }
        const savedSignature = dayEndEntrySignature(updatedEntries);
        if (dayEndEntrySignature(entriesRef.current) !== savedSignature) {
          return;
        }

        lastSavedSignatureRef.current = {
          date: dateStr,
          agent: normName,
          signature: savedSignature,
        };
        setLastSavedTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        setHasUnsavedChanges(false);
        // The cloud now has this exact list; remove only a matching draft.
        try {
          const rawDraft = localStorage.getItem(getWorkingDraftKey(dateStr, normName));
          if (rawDraft) {
            const parsed = JSON.parse(rawDraft);
            if (
              Array.isArray(parsed.entries) &&
              dayEndEntrySignature(parsed.entries) === savedSignature
            ) {
              localStorage.removeItem(getWorkingDraftKey(dateStr, normName));
            }
          }
        } catch (_) {}
      } catch (err) {
        console.warn('Auto-save error:', err);
      }
    }, 800);
  }, [supervisorPhone]);

  // 3. Load Bills for Selected Delivery Boy (with resilient Local Working Draft protection)
  const loadBillsForSelectedBoy = useCallback(async (boy: DeliveryBoy, dateStr: string, retry = 0) => {
    // An explicit replace (delete / clear) is writing right now. Wait for it
    // instead of returning an empty list: the old `return` left the newly
    // selected boy with no bills until a manual refresh.
    const pendingWrite = explicitWritePromiseRef.current;
    if (pendingWrite) {
      try {
        await pendingWrite;
      } catch (_) {}
    }
    // Captured AFTER waiting: any delete/clear that starts from now on must
    // invalidate the snapshot this load is about to read.
    const writeSeqAtStart = explicitWriteSeqRef.current;
    try {
      const normName = boy.name.trim().toUpperCase();
      // Claim ownership of the list at the exact moment we hand it to React.
      // Until this runs, date/boy switches keep the context null so neither the
      // draft writer nor the autosave can touch the new day.
      const claimEntries = (list: ItemEntry[]) => {
        entriesContextRef.current = { date: dateStr, agent: normName };
        setEntries(list);
      };

      // 1. Fetch cloud summary first
      const summary = await fetchDayEndReportForAgent(dateStr, boy.name, boy.id);
      let cloudEntries: ItemEntry[] = (summary && Array.isArray(summary.entries)) ? summary.entries : [];

      // Guard against race conditions when user switches boys/dates quickly
      if (selectedBoyRef.current?.name.trim().toUpperCase() !== normName) {
        return;
      }
      if (reportDateRef.current !== dateStr) {
        return;
      }

      // 2. Check local working draft — but only if it was written for THIS
      // date and delivery boy. Older drafts without metadata are still trusted
      // (they may hold unsaved scans); mismatched ones are discarded.
      const draftKey = getWorkingDraftKey(dateStr, normName);
      let draftEntries: ItemEntry[] = [];
      let draftTimestamp = 0;
      try {
        const rawDraft = localStorage.getItem(draftKey);
        if (rawDraft) {
          const parsed = JSON.parse(rawDraft);
          const wrongDate = parsed?.date && parsed.date !== dateStr;
          const wrongAgent = parsed?.agent && String(parsed.agent).trim().toUpperCase() !== normName;
          if (wrongDate || wrongAgent) {
            localStorage.removeItem(draftKey);
          } else if (Array.isArray(parsed.entries)) {
            draftEntries = parsed.entries;
            draftTimestamp = Number(parsed.timestamp) || 0;
          }
        }
      } catch (_) {}

      // 2b. Never display a bill under the wrong date. Any bill that was
      // scanned on another day and is already saved on that day is a stale
      // cross-date copy, so it is removed before it can be re-saved.
      cloudEntries = await filterEntriesCrossDateDuplicates(cloudEntries, dateStr, boy.name, boy.id);
      draftEntries = await filterEntriesCrossDateDuplicates(draftEntries, dateStr, boy.name, boy.id);

      // A delete/clear may have started (or even finished) while these cloud
      // reads were in flight. Abandon this stale snapshot; either the write's
      // finally block reloads, or we reload immediately if it already finished.
      if (explicitWriteSeqRef.current !== writeSeqAtStart) {
        if (explicitWritePromiseRef.current) {
          reloadAfterExplicitRef.current = true;
          return;
        }
        if (retry < 2) {
          return loadBillsForSelectedBoy(boy, dateStr, retry + 1);
        }
        return;
      }

      // 2c. Never let a background reload drop bills that exist only in memory.
      // The scanner appends bills faster than the debounced cloud save, so a
      // roster/realtime refresh used to replace this list with an older cloud
      // copy (the "40 added in the camera but only 37 in the list" bug).
      const ownerNow = entriesContextRef.current;
      const inMemoryEntries =
        ownerNow && ownerNow.date === dateStr && ownerNow.agent === normName
          ? entriesRef.current
          : [];
      const localUnsaved = hasUnsavedChangesRef.current ? inMemoryEntries : [];

      // A draft only wins if it was written AFTER the cloud row was last updated.
      // This preserves unsaved local work without resurrecting bills that staff deleted.
      const cloudUpdatedMs = summary?.updated_at ? new Date(summary.updated_at).getTime() : 0;
      const draftIsNewer = draftEntries.length > 0 && draftTimestamp > cloudUpdatedMs &&
        dayEndEntrySignature(draftEntries) !== dayEndEntrySignature(cloudEntries);

      // 3. Resolution (every branch is a union, never a shrink):
      if (cloudEntries.length > 0) {
        if (draftIsNewer) {
          // Never drop unsaved local bills: union cloud + draft + in-memory, local wins.
          const mergedEntries = mergeDayEndEntries(
            mergeDayEndEntries(cloudEntries, draftEntries),
            localUnsaved
          );
          claimEntries(mergedEntries);
          setHasUnsavedChanges(true);
          try {
            localStorage.setItem(draftKey, JSON.stringify({ entries: mergedEntries, timestamp: draftTimestamp, date: dateStr, agent: normName }));
          } catch (_) {}
        } else {
          const mergedEntries = mergeDayEndEntries(cloudEntries, localUnsaved);
          claimEntries(mergedEntries);
          setHasUnsavedChanges(mergedEntries.length > cloudEntries.length);
          try {
            localStorage.setItem(draftKey, JSON.stringify({
              entries: mergedEntries,
              timestamp: mergedEntries.length > cloudEntries.length ? Date.now() : (cloudUpdatedMs || Date.now()),
              date: dateStr,
              agent: normName,
            }));
          } catch (_) {}
        }
        if (summary?.updated_at) {
          setLastSavedTime(new Date(summary.updated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        }
      } else if (summary && summary.total_deliveries === 0) {
        // Cloud officially confirms 0 deliveries for this boy.
        // Never wipe a NEWER local draft (unsaved scanned bills) just because the
        // cloud row is empty or stale.
        if (draftIsNewer) {
          claimEntries(mergeDayEndEntries(draftEntries, localUnsaved));
          setHasUnsavedChanges(true);
          setLastSavedTime(null);
        } else if (localUnsaved.length > 0) {
          claimEntries(localUnsaved);
          setHasUnsavedChanges(true);
          setLastSavedTime(null);
        } else {
          claimEntries([]);
          setLastSavedTime(null);
          setHasUnsavedChanges(false);
          try {
            localStorage.removeItem(draftKey);
          } catch (_) {}
        }
      } else if (draftEntries.length > 0) {
        // Cross-contamination safeguard: if every entry in draft belongs to another delivery boy, purge it!
        const allClaimedByOther = draftEntries.every(
          (e) => crossAgentClaimedMapRef.current[numberKey(e.consumer_number)]
        );
        if (allClaimedByOther && draftEntries.length > 3) {
          claimEntries([]);
          setHasUnsavedChanges(false);
          setLastSavedTime(null);
          try {
            localStorage.removeItem(draftKey);
          } catch (_) {}
        } else {
          claimEntries(mergeDayEndEntries(draftEntries, localUnsaved));
          setHasUnsavedChanges(true);
          setLastSavedTime(null);
        }
      } else {
        claimEntries(localUnsaved);
        setLastSavedTime(null);
        setHasUnsavedChanges(localUnsaved.length > 0);
      }

      activeBoyIdentityRef.current = normName;
    } catch (err) {
      console.warn('Failed to load bills for boy:', err);
    }
  }, []);

  // 3b. Switch or Select Active Delivery Boy cleanly with ZERO cross-contamination
  const handleSelectBoy = useCallback(async (targetBoy: DeliveryBoy) => {
    const targetNorm = targetBoy.name.trim().toUpperCase();

    // If clicking the boy that is already active and loaded, just ensure tab is SCAN and BPCL report is synced
    if (
      selectedBoy?.name.trim().toUpperCase() === targetNorm &&
      activeBoyIdentityRef.current === targetNorm
    ) {
      setActiveTab('SCAN');
      setIsBoyDropdownOpen(false);
      setBoySearchQuery('');
      setActiveBpclReport(bpclReportsMap[targetNorm] || null);
      return;
    }

    // 1. Cancel any pending auto-saves immediately
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }

    // 2. If the current outgoing boy has unsaved changes, flush them for the OUTGOING boy
    const outgoingBoy = selectedBoyRef.current;
    if (outgoingBoy && hasUnsavedChanges && entriesRef.current.length > 0) {
      const outgoingNorm = outgoingBoy.name.trim().toUpperCase();
      const outgoingDraftKey = getWorkingDraftKey(reportDate, outgoingNorm);
      try {
        localStorage.setItem(outgoingDraftKey, JSON.stringify({
          entries: entriesRef.current,
          timestamp: Date.now(),
          date: reportDate,
          agent: outgoingNorm,
        }));
      } catch (_) {}
    }

    // 3. Clear all temporary form inputs and filters
    setRawInput('');
    setSingleInput('');
    setListSearchQuery('');
    setShowSuggestions(false);
    setHasUnsavedChanges(false);

    // 4. CRITICAL: Immediately clear entries in React state so the previous boy's numbers NEVER bleed into the new boy!
    activeBoyIdentityRef.current = targetNorm;
    entriesContextRef.current = null;
    setEntries([]); // Reset immediately!

    // 5. Update selected boy state
    setSelectedBoy(targetBoy);
    selectedBoyRef.current = targetBoy;
    setIsBoyDropdownOpen(false);
    setBoySearchQuery('');
    setActiveTab('SCAN');

    // 6. Fetch authoritative bills for the target boy
    await loadBillsForSelectedBoy(targetBoy, reportDate);

    // A second, faster click may have selected another boy while this load was
    // in flight. Never attach this boy's BPCL report to the newer selection.
    if (selectedBoyRef.current?.name.trim().toUpperCase() !== targetNorm) return;

    // 7. Load BPCL AI Report for the target boy
    setActiveBpclReport(bpclReportsMap[targetNorm] || null);
    fetchBpclReport(reportDate, targetBoy.name, targetBoy.id).then((rep) => {
      if (!rep) return;
      if (selectedBoyRef.current?.name.trim().toUpperCase() !== targetNorm) return;
      setActiveBpclReport(rep);
      setBpclReportsMap((prev) => ({ ...prev, [targetNorm]: rep }));
    });
  }, [selectedBoy, hasUnsavedChanges, reportDate, loadBillsForSelectedBoy, bpclReportsMap]);

  // Single source of truth for the 1-click "Bills Checked Done" toggle.
  // The old handlers ignored the boolean result of the database write, so a
  // failed save still showed a success toast and the badge never changed.
  const handleSetBoyCheckedDone = useCallback(
    async (boy: DeliveryBoy, nextStatus: boolean) => {
      const norm = boy.name.trim().toUpperCase();
      let saved = false;
      try {
        saved = await toggleBillsCheckedDone(reportDate, boy.name, boy.id, nextStatus);
      } catch (err) {
        console.warn('Could not save checked-done status:', err);
      }

      if (!saved) {
        toast.error(`Could not save Checked Done for ${boy.name}. Please retry.`, {
          id: `checked-${norm}`,
        });
        return;
      }

      try {
        const updated = await fetchAllBpclReportsForDate(reportDate, { force: true });
        if (reportDateRef.current === reportDate) {
          setBpclReportsMap(updated);
          if (selectedBoyRef.current?.name.trim().toUpperCase() === norm) {
            setActiveBpclReport(updated[norm] || null);
          }
        }
      } catch (err) {
        console.warn('Could not refresh BPCL status after checked toggle:', err);
      }

      toast.success(
        nextStatus
          ? `Marked ${boy.name}'s bills as Checked Done!`
          : `Unmarked Checked Done for ${boy.name}`,
        { id: `checked-${norm}` }
      );
    },
    [reportDate]
  );

  // Toggle "Bills Checked Done" for active selected delivery boy
  const handleToggleActiveCheckedDone = async () => {
    if (!selectedBoy) return;
    const norm = selectedBoy.name.trim().toUpperCase();
    const currentStatus =
      bpclReportsMap[norm]?.checked_done ?? activeBpclReport?.checked_done ?? false;
    await handleSetBoyCheckedDone(selectedBoy, !currentStatus);
  };

  // Helper to check if a consumer number is registered in BPCL online_bills for the active boy
  const isBpclOnlineBill = useCallback((consumerNo: string): boolean => {
    if (!activeBpclReport?.online_bills) return false;
    const key = numberKey(consumerNo);
    if (!key) return false;
    return activeBpclReport.online_bills.some(
      (b) => numberKey(b.consumer_number) === key
    );
  }, [activeBpclReport]);

  // 1-click Add a Pending BPCL Bill into Completed Deliveries
  const handleAddPendingBillToScanned = (bill: BpclBillItem) => {
    const rawNumber = (bill.consumer_number || '').trim();
    if (!rawNumber) return;
    const billKey = numberKey(rawNumber);

    // Bind the background enrichment to the list it was started for.
    const ownerNorm = selectedBoyRef.current?.name.trim().toUpperCase() || '';
    const ownerDate = reportDateRef.current;

    if (entriesRef.current.some((e) => numberKey(e.consumer_number) === billKey)) {
      toast('This consumer is already in Completed Deliveries', { icon: 'ℹ️' });
      return;
    }

    const isOnline =
      isBpclOnlineBill(rawNumber) ||
      /PayNBook|Online/i.test(bill.refill_type || '') ||
      /Online Paid/i.test(bill.status || '');

    // Add instantly from the BPCL report data. The DB lookup that used to run
    // first (up to several seconds when the consumer is not in the device
    // cache) now happens in the background and only enriches the row.
    const newEntry: ItemEntry = {
      consumer_number: rawNumber,
      consumer_name: bill.consumer_name || 'Consumer',
      address: '',
      mobile: '',
      found: true,
      source: 'manual',
      cylinder_type: '14.2KG_STD',
      payment_mode: isOnline ? 'UPI' : 'CASH',
      bpcl_paid: isOnline,
      empty_collected: true,
      scanned_at: new Date().toISOString(),
    };

    setEntries((prev) =>
      prev.some((e) => numberKey(e.consumer_number) === billKey)
        ? prev
        : [newEntry, ...prev]
    );
    setHasUnsavedChanges(true);

    toast.success(`Added #${rawNumber} (${bill.consumer_name || 'Consumer'}) to Completed Deliveries!`);

    void matchConsumerWithDatabase(rawNumber, bill.consumer_name)
      .then((match) => {
        if (!match?.found) return;
        if (
          selectedBoyRef.current?.name.trim().toUpperCase() !== ownerNorm ||
          reportDateRef.current !== ownerDate
        ) {
          return;
        }
        const matchKey = numberKey(match.consumer_number);
        setEntries((prev) => {
          // The matcher can return a corrected number (leading-zero / OCR
          // variant). If that corrected number is already in the list, keep the
          // existing row instead of creating a duplicate cons number.
          const conflict = prev.some(
            (entry) =>
              numberKey(entry.consumer_number) === matchKey &&
              numberKey(entry.consumer_number) !== billKey
          );
          if (conflict) return prev;

          return prev.map((entry) =>
            numberKey(entry.consumer_number) === billKey
              ? {
                  ...entry,
                  consumer_id: match.consumer_id || entry.consumer_id,
                  consumer_number: match.consumer_number || entry.consumer_number,
                  consumer_name: match.consumer_name || entry.consumer_name,
                  address: match.address || entry.address,
                  mobile: match.mobile || entry.mobile,
                  found: true,
                }
              : entry
          );
        });
      })
      .catch(() => {});
  };

  // Mark scanned bills that are confirmed as BPCL Online (PayNBook). CASH bills
  // are converted to UPI for backwards compatibility, and the explicit
  // bpcl_paid flag lets the Staff Book report them under "BPCL Paid" instead of
  // "UPI / QR".
  const autoConvertOnlineBills = useCallback((
    currentEntries: ItemEntry[],
    report: BpclReportData | null
  ): { updatedEntries: ItemEntry[]; convertedCount: number; flaggedCount: number; changedCount: number } => {
    if (!report || !report.online_bills || report.online_bills.length === 0) {
      return { updatedEntries: currentEntries, convertedCount: 0, flaggedCount: 0, changedCount: 0 };
    }

    const onlineConsSet = new Set(
      report.online_bills.map((b) => numberKey(b.consumer_number)).filter(Boolean)
    );

    let convertedCount = 0;
    let flaggedCount = 0;
    const updatedEntries = currentEntries.map((entry) => {
      const key = numberKey(entry.consumer_number);
      if (!key || !onlineConsSet.has(key)) return entry;

      if (entry.payment_mode === 'CASH') {
        convertedCount++;
        return {
          ...entry,
          payment_mode: 'UPI' as const,
          bpcl_paid: true,
        };
      }

      if (entry.payment_mode === 'UPI' && entry.bpcl_paid !== true) {
        flaggedCount++;
        return {
          ...entry,
          bpcl_paid: true,
        };
      }

      return entry;
    });

    return {
      updatedEntries,
      convertedCount,
      flaggedCount,
      changedCount: convertedCount + flaggedCount,
    };
  }, []);

  // Handler to manually or automatically convert a single bill to Online (UPI).
  // The entries change is what schedules the save; no side effects inside the
  // state updater (React may run updaters more than once).
  const handleConvertBillToOnline = useCallback((consumerNo: string) => {
    const key = numberKey(consumerNo);
    setEntries((prev) => {
      const idx = prev.findIndex((e) => numberKey(e.consumer_number) === key);
      if (idx === -1) return prev;
      const updated = [...prev];
      // A bill confirmed by the BPCL online list must be flagged as BPCL-paid,
      // not as an ordinary UPI/QR payment; Staff Book reports them separately.
      updated[idx] = { ...updated[idx], payment_mode: 'UPI', bpcl_paid: true };
      return updated;
    });
    setHasUnsavedChanges(true);
    toast.success(`⚡ Converted #${consumerNo} to Online!`);
  }, []);

  // Handler to convert ALL online conflicts to Online
  const handleConvertAllOnlineConflicts = useCallback(() => {
    if (!activeBpclReport || !selectedBoy) return;
    const { updatedEntries, changedCount } = autoConvertOnlineBills(entries, activeBpclReport);
    if (changedCount > 0) {
      setEntries(updatedEntries);
      setHasUnsavedChanges(true);
      triggerAutoSave(updatedEntries, selectedBoy, reportDate);
      toast.success(`⚡ Marked ${changedCount} BPCL online bill${changedCount > 1 ? 's' : ''} as BPCL Paid!`);
    } else {
      toast('All online bills are already marked as BPCL Paid', { icon: 'ℹ️' });
    }
  }, [activeBpclReport, entries, selectedBoy, reportDate, triggerAutoSave, autoConvertOnlineBills]);

  // Effect: automatically flag BPCL Online bills whenever the report or the
  // delivery list changes.
  useEffect(() => {
    if (!activeBpclReport?.online_bills || activeBpclReport.online_bills.length === 0) return;
    if (entries.length === 0 || !selectedBoy) return;

    const { updatedEntries, changedCount } = autoConvertOnlineBills(entries, activeBpclReport);
    if (changedCount > 0) {
      setEntries(updatedEntries);
      setHasUnsavedChanges(true);
      triggerAutoSave(updatedEntries, selectedBoy, reportDate);
      toast.success(
        `⚡ Marked ${changedCount} BPCL online bill${changedCount > 1 ? 's' : ''} as BPCL Paid!`,
        { id: 'auto-convert-online-toast' }
      );
    }
  }, [activeBpclReport, entries, selectedBoy, reportDate, triggerAutoSave, autoConvertOnlineBills]);

  // App Switch / Background / Pagehide Emergency Flush:
  // Persists ONLY genuinely unsaved work. A stale tab must never overwrite newer
  // bills that were added by another staff device.
  useEffect(() => {
    const flushUnsavedWork = () => {
      const boy = selectedBoyRef.current;
      const currentEntries = entriesRef.current;
      const currentDate = reportDateRef.current;

      if (!hasUnsavedChangesRef.current) return;
      if (boy && currentEntries.length > 0) {
        const normName = boy.name.trim().toUpperCase();
        if (activeBoyIdentityRef.current !== normName) return;
        // Never flush the previous day's list into the newly selected date.
        if (entriesContextRef.current?.date !== currentDate || entriesContextRef.current?.agent !== normName) return;

        const draftKey = getWorkingDraftKey(currentDate, normName);
        try {
          localStorage.setItem(draftKey, JSON.stringify({
            entries: currentEntries,
            timestamp: Date.now(),
            date: currentDate,
            agent: normName,
          }));
        } catch (_) {}

        saveDayEndReportToDatabase({
          report_date: currentDate,
          agent_id: boy.id,
          agent_name: boy.name,
          entries: currentEntries as any,
          supervisor_phone: supervisorPhone,
          sender_session_id: sessionClientIdRef.current,
        })
          .then((result) => {
            if (!result.success) return;
            // Do not mark the list saved if new bills were scanned while this
            // background save was in flight.
            const latest = entriesRef.current;
            if (
              dayEndEntrySignature(latest) !== dayEndEntrySignature(currentEntries)
            ) {
              return;
            }
            // The operator may have switched date/boy while this background
            // save was in flight; its result belongs to the old selection.
            if (reportDateRef.current !== currentDate) return;
            if (selectedBoyRef.current?.name.trim().toUpperCase() !== normName) {
              return;
            }
            lastSavedSignatureRef.current = {
              date: currentDate,
              agent: normName,
              signature: dayEndEntrySignature(currentEntries),
            };
            setLastSavedTime(
              new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            );
            setHasUnsavedChanges(false);
            try {
              const rawDraft = localStorage.getItem(draftKey);
              if (rawDraft) {
                const parsed = JSON.parse(rawDraft);
                if (
                  Array.isArray(parsed.entries) &&
                  dayEndEntrySignature(parsed.entries) ===
                    dayEndEntrySignature(currentEntries)
                ) {
                  localStorage.removeItem(draftKey);
                }
              }
            } catch (_) {}
          })
          .catch(() => {});
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushUnsavedWork();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', flushUnsavedWork);
    window.addEventListener('beforeunload', flushUnsavedWork);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', flushUnsavedWork);
      window.removeEventListener('beforeunload', flushUnsavedWork);
    };
  }, [supervisorPhone]);

  // When the tab comes back to the foreground, pull anything another staff
  // device saved while this screen was backgrounded (Realtime sockets are
  // often suspended by mobile browsers, so this is the reliable path).
  useEffect(() => {
    let lastVisibleRefresh = 0;

    // If the app was backgrounded/offline while bills were still unsaved, a
    // failed autosave had nothing to retry it. Re-arm the save on reconnect or
    // foreground return so "Unsaved Changes" cannot stay stuck forever.
    const retryUnsavedSave = () => {
      if (!hasUnsavedChangesRef.current) return;
      const boy = selectedBoyRef.current;
      const currentEntries = entriesRef.current;
      if (!boy || currentEntries.length === 0) return;
      const norm = boy.name.trim().toUpperCase();
      const owner = entriesContextRef.current;
      if (
        !owner ||
        owner.date !== reportDateRef.current ||
        owner.agent !== norm
      ) {
        return;
      }
      triggerAutoSave(currentEntries, boy, reportDateRef.current);
    };

    const handleVisible = () => {
      if (document.visibilityState !== 'visible') return;

      retryUnsavedSave();

      // Pending/online counts change often on other phones. Refresh just that
      // small map on every foreground return; a suspended socket may have
      // missed the broadcast.
      void refreshBpclCounts();

      // Switching briefly to another app and back must not refresh/re-render
      // the scan screen. Catch up only after a longer background period.
      if (Date.now() - lastVisibleRefresh < 5 * 60 * 1000) return;
      lastVisibleRefresh = Date.now();

      loadRosterData(reportDateRef.current, true);
      if (isLiveScannerOpenRef.current) return;
      if (explicitWritePromiseRef.current) return;
      const boy = selectedBoyRef.current;
      if (boy && !hasUnsavedChangesRef.current) {
        loadBillsForSelectedBoy(boy, reportDateRef.current);
      }
    };

    const handleOnline = () => {
      // Reconnected after a network drop: catch up on missed BPCL changes and
      // retry any bill list that never reached the database.
      retryUnsavedSave();
      void refreshBpclCounts();
    };

    document.addEventListener('visibilitychange', handleVisible);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisible);
      window.removeEventListener('online', handleOnline);
    };
  }, [loadRosterData, loadBillsForSelectedBoy, refreshBpclCounts, triggerAutoSave]);

  // Synchronous write-ahead to localStorage on ANY change to entries
  useEffect(() => {
    if (!selectedBoy) return;
    const normName = selectedBoy.name.trim().toUpperCase();
    // SAFETY GUARD: Never write entries to disk if they belong to another boy or are mid-switch!
    if (activeBoyIdentityRef.current !== normName) return;
    // SAFETY GUARD: the list must actually belong to the visible date. On a
    // date switch the old list is still in state for a moment; writing it under
    // the new date key is what contaminated day-end reports with yesterday's bills.
    const owner = entriesContextRef.current;
    if (!owner || owner.date !== reportDate || owner.agent !== normName) return;

    const draftKey = getWorkingDraftKey(reportDate, normName);
    try {
      // Safety: never overwrite a real draft with a transient empty list
      if (entries.length === 0) {
        const existingRaw = localStorage.getItem(draftKey);
        if (existingRaw) {
          const parsedExisting = JSON.parse(existingRaw);
          if (Array.isArray(parsedExisting.entries) && parsedExisting.entries.length > 0) {
            return;
          }
        }
      }
      localStorage.setItem(draftKey, JSON.stringify({
        entries,
        timestamp: Date.now(),
        date: reportDate,
        agent: normName,
      }));
    } catch (_) {}
  }, [entries, selectedBoy, reportDate]);

  // Debounced background auto-save to cloud database whenever entries change.
  //
  // Deliberately NOT gated on `hasUnsavedChanges` and not in its dependency
  // list: an older save completing used to flip that flag to false, which
  // cancelled the timer scheduled for the newest bills (the autosave race that
  // silently lost the last few scans). The list is always saved as it is when
  // the timer fires.
  useEffect(() => {
    if (!selectedBoy || entries.length === 0) return;
    const normName = selectedBoy.name.trim().toUpperCase();
    // SAFETY GUARD: Do not auto-save if entries belong to another boy!
    if (activeBoyIdentityRef.current !== normName) return;
    // SAFETY GUARD: never save the previous day's list under the new date.
    const owner = entriesContextRef.current;
    if (!owner || owner.date !== reportDate || owner.agent !== normName) return;

    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
    }

    autoSaveTimerRef.current = setTimeout(async () => {
      // Re-check ownership at fire time (the user may have switched date/boy).
      const firedOwner = entriesContextRef.current;
      if (!firedOwner || firedOwner.date !== reportDate || firedOwner.agent !== normName) return;

      // Wait for any explicit replace-mode write (delete / clear) before
      // deciding to save: running a merge while that write is in flight would
      // re-add the deleted bill from the stale cloud copy.
      const pendingExplicit = explicitWritePromiseRef.current;
      if (pendingExplicit) {
        try {
          await pendingExplicit;
        } catch (_) {}
        const afterExplicit = lastSavedSignatureRef.current;
        if (
          afterExplicit &&
          afterExplicit.date === reportDate &&
          afterExplicit.agent === normName &&
          afterExplicit.signature === dayEndEntrySignature(entriesRef.current)
        ) {
          return;
        }
      }

      // Save the CURRENT list, not the render that scheduled this timer.
      const snapshot = entriesRef.current;
      if (snapshot.length === 0) return;

      // Nothing new since the last successful cloud write: skip (avoids a
      // save/realtime/save loop and protects an explicit delete).
      const pendingSignature = dayEndEntrySignature(snapshot);
      const lastSaved = lastSavedSignatureRef.current;
      if (
        lastSaved &&
        lastSaved.date === reportDate &&
        lastSaved.agent === normName &&
        lastSaved.signature === pendingSignature
      ) {
        return;
      }

      try {
        const result = await saveDayEndReportToDatabase({
          report_date: reportDate,
          agent_id: selectedBoy.id,
          agent_name: selectedBoy.name,
          entries: snapshot as any,
          supervisor_phone: supervisorPhone,
          sender_session_id: sessionClientIdRef.current,
        });
        if (!result.success) {
          console.warn('Auto-save failed:', result.error);
          if (/locked/i.test(result.error || '')) {
            toast.error(
              result.error ||
                'This day is locked. Unlock it before adding bills.',
              { id: 'locked-day-autosave' }
            );
          }
          return;
        }

        lastSavedSignatureRef.current = {
          date: reportDate,
          agent: normName,
          signature: pendingSignature,
        };

        // Only mark the list saved — and only drop the draft — when no newer
        // bill arrived while this save was in flight. Otherwise the next
        // `entries` change keeps the draft and schedules another save.
        const ownerAfterSave = entriesContextRef.current;
        if (
          !ownerAfterSave ||
          ownerAfterSave.date !== reportDate ||
          ownerAfterSave.agent !== normName
        ) {
          return;
        }
        const latest = entriesRef.current;
        if (dayEndEntrySignature(snapshot) !== dayEndEntrySignature(latest)) {
          return;
        }

        setLastSavedTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        setHasUnsavedChanges(false);
        // The cloud now has this list; remove the redundant draft so localStorage
        // does not fill up over weeks and block login.
        try {
          const draftKey = getWorkingDraftKey(reportDate, normName);
          const raw = localStorage.getItem(draftKey);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (
              Array.isArray(parsed.entries) &&
              dayEndEntrySignature(parsed.entries) === dayEndEntrySignature(snapshot)
            ) {
              localStorage.removeItem(draftKey);
            }
          }
        } catch (_) {}
      } catch (err) {
        console.warn('Auto-save error:', err);
      }
    }, 1000);

    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [entries, selectedBoy, reportDate, supervisorPhone]);

  useEffect(() => {
    if (!selectedBoy) return;
    // Never replace the list while the camera scanner is open: bills are added
    // there continuously and the cloud copy lags behind the in-memory list.
    if (isLiveScannerOpenRef.current) return;
    loadBillsForSelectedBoy(selectedBoy, reportDate);
  }, [reportDate, loadBillsForSelectedBoy]);

  // Restore the saved/agent scan list once after initialization. Normal boy
  // clicks already load their bills in handleSelectBoy, so this does not
  // duplicate work.
  useEffect(() => {
    if (!needsScanRestoreRef.current || !selectedBoy) return;
    needsScanRestoreRef.current = false;
    void loadBillsForSelectedBoy(selectedBoy, reportDate);
  }, [selectedBoy, reportDate, loadBillsForSelectedBoy]);

  // 4. Real-time Multi-Staff Sync Listener (Silent & Debounced - No Screen Flickers, No Disruptive Toasts)
  useEffect(() => {
    const mySessionId = sessionClientIdRef.current;
    let syncDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const channel = supabase.channel('bgcls_cash_memo_live_sync');
    channel
      .on('broadcast', { event: 'cash_memos_updated' }, (payload) => {
        const data = payload?.payload;
        if (!data || data.report_date !== reportDate) return;

        // Skip our own broadcasts
        if (data.sender_session_id && data.sender_session_id === mySessionId) {
          return;
        }

        // Debounce background roster sync so rapid scanning by other staff
        // updates data smoothly in one batch instead of firing 10 immediate reloads
        if (syncDebounceTimer) {
          clearTimeout(syncDebounceTimer);
        }

        syncDebounceTimer = setTimeout(() => {
          // Refresh only the boy that changed. The broadcast includes enough
          // identity to fetch one report; a full roster reload would download
          // every boy's entries + BPCL notes + 7 days of notes again.
          const norm = (data.agent_name || '').trim().toUpperCase();
          // A load-target-only broadcast has no bill counts. Never treat that
          // as "0 bills" or it would wipe the roster numbers.
          const reportedTotal =
            data.total_deliveries === undefined || data.total_deliveries === null
              ? null
              : Number(data.total_deliveries || 0);
          if (norm) {
            // Update the load summary from the small broadcast payload; no
            // settlement row / notes query is needed.
            setSettlementLoadsMap((prev) => {
              const current = prev[norm] || {
                supplied_cylinders: 0,
                load_target: null,
                cash_cylinders: 0,
                online_cylinders: 0,
                upi_cylinders: 0,
                due_cylinders: 0,
              };
              return {
                ...prev,
                [norm]: {
                  supplied_cylinders: Number(
                    data.supplied_cylinders ?? current.supplied_cylinders ?? 0
                  ),
                  load_target:
                    data.load_target !== undefined
                      ? data.load_target === null
                        ? null
                        : Number(data.load_target)
                      : current.load_target ?? null,
                  cash_cylinders: Number(
                    data.cash_cylinders ?? current.cash_cylinders ?? 0
                  ),
                  online_cylinders: Number(
                    data.online_cylinders ?? current.online_cylinders ?? 0
                  ),
                  upi_cylinders: Number(data.upi_cylinders ?? current.upi_cylinders ?? 0),
                  due_cylinders: Number(data.due_cylinders ?? current.due_cylinders ?? 0),
                },
              };
            });

            if (reportedTotal === 0) {
              setRosterSummaries((prev) => {
                const existing = prev[norm];
                return {
                  ...prev,
                  [norm]: {
                    ...(existing || {
                      report_date: reportDate,
                      agent_id: data.agent_id,
                      agent_name: data.agent_name,
                    }),
                    total_deliveries: 0,
                    domestic_14kg: 0,
                    composite_10kg: 0,
                    commercial_19kg: 0,
                    empties_collected: 0,
                    cash_count: 0,
                    upi_count: 0,
                    due_count: 0,
                    entries: [],
                  } as DayEndReportSummary,
                };
              });
            } else if (reportedTotal !== null) {
              void fetchDayEndReportForAgent(reportDate, data.agent_name, data.agent_id).then(
                (summary) => {
                  if (reportDateRef.current !== reportDate || !summary) return;
                  setRosterSummaries((prev) => ({ ...prev, [norm]: summary }));
                }
              );
            }
          }

          // If current user is in SCAN view for this delivery boy, sync bills silently without clobbering unsaved edits
          if (
            reportedTotal !== null &&
            activeTabRef.current === 'SCAN' &&
            !isLiveScannerOpenRef.current &&
            !explicitWritePromiseRef.current &&
            selectedBoyRef.current &&
            data.agent_name?.trim().toUpperCase() === selectedBoyRef.current.name.trim().toUpperCase()
          ) {
            if (!hasUnsavedChangesRef.current) {
              loadBillsForSelectedBoy(selectedBoyRef.current, reportDate);
            }
          }
        }, 300);
      })
      .subscribe();

    // Listen to realtime BPCL AI Status Report updates from other devices (Silent)
    const bpclChannel = supabase.channel('bgcls_bpcl_channel');
    bpclChannel
      .on('broadcast', { event: 'bpcl_report_updated' }, (payload) => {
        if (payload?.payload?.dateStr !== reportDate) return;
        // Apply every broadcast immediately. A single shared debounce timer
        // used to drop the first boy's update when two reports arrived close
        // together, leaving stale pending/online counts on the roster.
        const report = payload?.payload?.reportData as BpclReportData | undefined;
        if (!report) return;
        const norm = (report.agent_name || payload?.payload?.agentName || '')
          .trim()
          .toUpperCase();
        if (!norm) return;

        setLocalBpclReport(reportDate, norm, report);
        setBpclReportsMap((prev) => ({ ...prev, [norm]: report }));
        if (selectedBoyRef.current?.name.trim().toUpperCase() === norm) {
          setActiveBpclReport(report);
        }
      })
      .subscribe();

    const handleLocalUpdate = (e: any) => {
      if (e?.detail?.report_date !== reportDate) return;
      const agentName = String(e?.detail?.agent_name || '').trim();
      if (!agentName) return;
      const norm = agentName.toUpperCase();

      // Refresh only this boy's summary. A full roster reload would re-download
      // every boy's entries after every local save.
      void fetchDayEndReportForAgent(reportDate, agentName).then((summary) => {
        if (reportDateRef.current !== reportDate) return;
        setRosterSummaries((prev) => {
          if (summary) return { ...prev, [norm]: summary };
          // A transient read failure must not invent a "0 bills" summary and
          // hide the boy's bills. The local save/delete handlers already set the
          // zero count when the list was really cleared.
          return prev;
        });
      });
    };
    window.addEventListener('bgcls-day-end-updated', handleLocalUpdate);

    const handleBpclLocalUpdate = (e: any) => {
      if (e?.detail?.dateStr !== reportDate) return;
      const report = e?.detail?.reportData as BpclReportData | undefined;
      if (!report) return;
      const norm = (report.agent_name || e?.detail?.agentName || '')
        .trim()
        .toUpperCase();
      if (!norm) return;
      setBpclReportsMap((prev) => ({ ...prev, [norm]: report }));
      if (selectedBoyRef.current?.name.trim().toUpperCase() === norm) {
        setActiveBpclReport(report);
      }
    };
    window.addEventListener('bgcls-bpcl-updated', handleBpclLocalUpdate);

    return () => {
      if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
      supabase.removeChannel(channel);
      supabase.removeChannel(bpclChannel);
      window.removeEventListener('bgcls-day-end-updated', handleLocalUpdate);
      window.removeEventListener('bgcls-bpcl-updated', handleBpclLocalUpdate);
    };
  }, [reportDate, loadRosterData, loadBillsForSelectedBoy]);

  // 5. KPIs & Statistics Calculation
  const kpis = useMemo(() => {
    const totalDeliveries = entries.length;
    const count14kg = entries.filter((e) => e.cylinder_type === '14.2KG_STD').length;
    const count10kg = entries.filter((e) => e.cylinder_type === '10KG_LITE').length;
    const count19kg = entries.filter((e) => e.cylinder_type === '19KG_COMM').length;
    const emptiesCollected = entries.filter((e) => e.empty_collected).length;
    const cashCount = entries.filter((e) => e.payment_mode === 'CASH').length;
    const upiCount = entries.filter((e) => e.payment_mode === 'UPI').length;
    const dueCount = entries.filter((e) => e.payment_mode === 'DUE').length;

    return {
      totalDeliveries,
      count14kg,
      count10kg,
      count19kg,
      emptiesCollected,
      cashCount,
      upiCount,
      dueCount,
    };
  }, [entries]);

  // 6. Save Bills Directly to Database
  const handleSaveToDatabase = async () => {
    if (!selectedBoy) {
      toast.error('Please select a delivery boy');
      return;
    }

    // Bind this save to the boy/date it was started for. The operator can tap
    // another boy while the request is in flight; the success handlers must not
    // then mark THAT list saved or write this roster count into another date.
    const savedDate = reportDate;
    const savedBoy = selectedBoy;
    const savedNorm = savedBoy.name.trim().toUpperCase();
    const isSameSelection = () =>
      reportDateRef.current === savedDate &&
      selectedBoyRef.current?.name.trim().toUpperCase() === savedNorm;

    // Anti-Fraud Warning Guard: Check if there are duplicate bills claimed (today or last 7 days)
    const duplicateList = entries.filter((e) => {
      // Use the live claim map; a stored duplicate flag may be stale after a delete.
      return !!crossAgentClaimedMap[numberKey(e.consumer_number)];
    });

    if (duplicateList.length > 0) {
      const firstDup = duplicateList[0];
      const firstClaimant = crossAgentClaimedMap[numberKey(firstDup.consumer_number)];
      const duplicateNotice = firstClaimant
        ? formatDuplicateClaimNotice(firstClaimant, reportDate).shortNotice
        : `already given by ${firstDup.duplicate_of_agent || 'another delivery boy'}`;
      const proceed = window.confirm(
        `🚨 DOUBLE BILL SCAM ALERT!\n\n${duplicateList.length} bill(s) in this list were ALREADY SUBMITTED (last 7 days)!\n\nExample: Bill #${firstDup.consumer_number} (${firstDup.consumer_name}) — ${duplicateNotice}.\n\nAre you sure staff wants to save duplicate bills for ${selectedBoy.name}?`
      );
      if (!proceed) {
        toast.error('Save cancelled to prevent double-crediting duplicate bills.');
        return;
      }
    }

    setIsSavingDb(true);
    const toastId = toast.loading(`Saving ${entries.length} bills for ${selectedBoy.name} to database...`);

    try {
      const session = (await supabase.auth.getSession()).data.session;
      const staffName = session?.user?.user_metadata?.name || session?.user?.email?.split('@')[0] || 'Staff';

      const result = await saveDayEndReportToDatabase({
        report_date: savedDate,
        agent_id: savedBoy.id,
        agent_name: savedBoy.name,
        entries,
        scanned_by_staff: staffName,
        supervisor_phone: supervisorPhone,
        sender_session_id: sessionClientIdRef.current,
      });

      if (!result.success) {
        toast.error(
          result.error || 'Failed to save to database. Preserved in local storage.',
          { id: toastId }
        );
        return;
      }

      const nowFormatted = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (isSameSelection()) {
        setLastSavedTime(nowFormatted);
        setHasUnsavedChanges(false);
      }

      // Instantly update local roster state so scam alerts and bills refresh immediately!
      lastSavedSignatureRef.current = {
        date: savedDate,
        agent: savedNorm,
        signature: dayEndEntrySignature(entries),
      };

      // The cloud has the list; keep localStorage from growing forever.
      try {
        localStorage.removeItem(getWorkingDraftKey(savedDate, savedNorm));
      } catch (_) {}

      if (reportDateRef.current === savedDate) {
        setRosterSummaries((prev) => ({
          ...prev,
          [savedNorm]: {
            ...prev[savedNorm],
            report_date: savedDate,
            agent_id: savedBoy.id,
            agent_name: savedBoy.name,
            total_deliveries: entries.length,
            domestic_14kg: entries.filter((e) => e.cylinder_type === '14.2KG_STD').length,
            composite_10kg: entries.filter((e) => e.cylinder_type === '10KG_LITE').length,
            commercial_19kg: entries.filter((e) => e.cylinder_type === '19KG_COMM').length,
            empties_collected: entries.filter((e) => e.empty_collected).length,
            cash_count: entries.filter((e) => e.payment_mode === 'CASH').length,
            upi_count: entries.filter((e) => e.payment_mode === 'UPI').length,
            due_count: entries.filter((e) => e.payment_mode === 'DUE').length,
            entries: [...entries],
            updated_at: new Date().toISOString(),
          },
        }));
      }

      // Refresh the roster quietly in the background. The old non-silent call
      // replaced this screen with the full-page roster spinner after every save.
      void loadRosterData(savedDate, true);

      toast.success(
        entries.length === 0
          ? `✅ Cleared bills for ${savedBoy.name} in database!`
          : `✅ Saved ${entries.length} bills for ${savedBoy.name} in database!`,
        { id: toastId }
      );
    } catch (err: any) {
      console.error('Failed to save bills to database:', err);
      toast.error('Failed to save to database. Preserved in local storage.', { id: toastId });
    } finally {
      setIsSavingDb(false);
    }
  };

  // 7. Handle Date Switching
  const handleDateChange = (newDate: string) => {
    if (!newDate || newDate === reportDate) return;

    // 1. Flush any genuinely unsaved work for the OUTGOING date first, so the
    // pending debounce can never fire later while the new date is active.
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    const outgoingBoy = selectedBoyRef.current;
    const outgoingEntries = entriesRef.current;
    const outgoingDate = reportDateRef.current;
    if (outgoingBoy && outgoingEntries.length > 0 && hasUnsavedChangesRef.current) {
      const outgoingNorm = outgoingBoy.name.trim().toUpperCase();
      const owner = entriesContextRef.current;
      if (owner?.date === outgoingDate && owner?.agent === outgoingNorm) {
        try {
          localStorage.setItem(getWorkingDraftKey(outgoingDate, outgoingNorm), JSON.stringify({
            entries: outgoingEntries,
            timestamp: Date.now(),
            date: outgoingDate,
            agent: outgoingNorm,
          }));
        } catch (_) {}
        saveDayEndReportToDatabase({
          report_date: outgoingDate,
          agent_id: outgoingBoy.id,
          agent_name: outgoingBoy.name,
          entries: outgoingEntries as any,
          supervisor_phone: supervisorPhone,
          sender_session_id: sessionClientIdRef.current,
        }).catch(() => {});
      }
    }

    // 2. Invalidate the list ownership and clear it BEFORE the date changes.
    // Until the new date's bills finish loading, neither the draft writer nor
    // the autosave is allowed to persist anything for the new date.
    entriesContextRef.current = null;
    activeBoyIdentityRef.current = null;
    setEntries([]);
    setHasUnsavedChanges(false);
    setLastSavedTime(null);

    // 3. Clear every date-scoped cache immediately. Leaving the previous date's
    // roster/BPCL/7-day maps in state is what made the new date look like it
    // already had bills and produced false "scam" badges until the async reload
    // finished. They are repopulated for `newDate` by loadRosterData.
    setRosterSummaries({});
    setSettlementLoadsMap({});
    setPast7DaysBillsMap({});
    setBpclReportsMap({});
    setActiveBpclReport(null);
    lastSavedSignatureRef.current = null;

    activeDateRef.current = newDate;
    setReportDate(newDate);
    // Do not show the previous date's lock banner while the new date's lock
    // state is being fetched.
    setIsDayLockedState(false);

    // Load the new date's downside flags immediately. Otherwise the previous
    // date's sets stay in state for a render and the reconciliation effect can
    // write them into the new date's local key (a local-only "status change").
    pendingStatusRef.current.clear();
    bpclMapDateRef.current = null;
    // Do not let the previous date's 30-second throttle suppress the first
    // pending/online refresh of the date now being opened.
    lastBpclRefreshAtRef.current = 0;
    try {
      const storedArchived = localStorage.getItem(`bgcls_archived_boys_${newDate}`);
      setArchivedBoyNames(storedArchived ? new Set(JSON.parse(storedArchived)) : new Set());
      const storedNoSupply = localStorage.getItem(`bgcls_no_supply_boys_${newDate}`);
      setNoSupplyBoyNames(storedNoSupply ? new Set(JSON.parse(storedNoSupply)) : new Set());
    } catch (_) {
      setArchivedBoyNames(new Set());
      setNoSupplyBoyNames(new Set());
    }

    setListSearchQuery('');
    toast(`Viewing Date: ${newDate}`, { icon: '📅' });
  };

  // 8. Search Auto-complete: local Dexie first, with a cloud fallback so a
  // number/name still resolves on a phone that has not synced the 33k master.
  useEffect(() => {
    const query = singleInput.trim();
    if (!query || query.length < 2) {
      setSuggestions([]);
      setShowSuggestions(false);
      setSearchMessage('');
      return;
    }

    let alive = true;
    const timer = setTimeout(async () => {
      setIsSearching(true);
      setSearchMessage('');
      try {
        const results = await searchConsumers(query, 15, searchField);
        if (!alive) return;
        setSuggestions(results);
        setShowSuggestions(true);
        setSearchMessage(
          results.length === 0
            ? 'No matching consumer found. If this phone has never synced the customer master, resync it from Manager Dashboard or Agent Search.'
            : ''
        );
      } catch (err) {
        console.error('Search error:', err);
        if (!alive) return;
        setSuggestions([]);
        setShowSuggestions(true);
        setSearchMessage('Search failed. Check your connection and try again.');
      } finally {
        if (alive) setIsSearching(false);
      }
    }, 150);

    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [singleInput, searchField]);

  // 9. Select Consumer from Suggestion
  const handleSelectSuggestion = (consumer: Consumer) => {
    const consumerKey = numberKey(consumer.consumer_number);
    if (entriesRef.current.some((e) => numberKey(e.consumer_number) === consumerKey)) {
      toast.error(`Consumer #${consumer.consumer_number} is already added`);
      setShowSuggestions(false);
      return;
    }

    const otherClaimant = crossAgentClaimedMap[numberKey(consumer.consumer_number)];
    if (otherClaimant) {
      const notice = formatDuplicateClaimNotice(otherClaimant, reportDate);
      toast.error(
        `🚨 DOUBLE BILL ALERT! #${consumer.consumer_number} was ${notice.shortNotice}!`,
        { duration: 8000, id: 'duplicate-alert' }
      );
    }

    const newEntry: ItemEntry = {
      consumer_id: consumer.id,
      consumer_number: consumer.consumer_number,
      consumer_name: consumer.consumer_name,
      address: consumer.address,
      mobile: consumer.mobile,
      found: true,
      source: 'local',
      cylinder_type: consumer.cylinder_type === '10KG_LITE' ? '10KG_LITE' : (consumer.cylinder_type as string) === '19KG_COMM' ? '19KG_COMM' : '14.2KG_STD',
      payment_mode: isBpclOnlineBill(consumer.consumer_number) ? 'UPI' : 'CASH',
      bpcl_paid: isBpclOnlineBill(consumer.consumer_number),
      empty_collected: true,
      scanned_at: new Date().toISOString(),
      duplicate_of_agent: otherClaimant ? otherClaimant.agentName : undefined,
      duplicate_claimed_date: otherClaimant ? otherClaimant.date : undefined,
    };

    setEntries((prev) => [...prev, newEntry]);
    setHasUnsavedChanges(true);
    setSingleInput('');
    setShowSuggestions(false);
    toast.success(`Added ${consumer.consumer_name} (#${consumer.consumer_number})`);
  };

  // 10. Add Single Consumer (via input or Enter)
  const handleAddSingle = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanInput = singleInput.trim();
    if (!cleanInput) return;
    const cleanKey = numberKey(cleanInput);

    // The DB lookup below can take a moment; never append this entry to a
    // different delivery boy/date if the operator switches meanwhile.
    const targetNorm = selectedBoyRef.current?.name.trim().toUpperCase() || '';
    const targetDate = reportDateRef.current;
    const targetMatches = () =>
      (selectedBoyRef.current?.name.trim().toUpperCase() || '') === targetNorm &&
      reportDateRef.current === targetDate;

    // Mobile mode searches ONLY mobile numbers; never treat the phone number
    // as a consumer number.
    if (searchField === 'mobile') {
      const digits = cleanInput.replace(/\D/g, '');
      if (digits.length < 10) {
        toast.error('Enter a 10-digit mobile number.');
        return;
      }
      const mobileCandidates = await searchConsumers(digits.slice(-10), 10, 'mobile');
      if (!targetMatches()) return;
      const wanted = digits.slice(-10);
      const exactMobileHits = mobileCandidates.filter(
        (c) => String(c.mobile || '').replace(/\D/g, '').slice(-10) === wanted
      );
      if (exactMobileHits.length === 1) {
        handleSelectSuggestion(exactMobileHits[0]);
        return;
      }
      if (exactMobileHits.length > 1) {
        setSuggestions(exactMobileHits);
        setShowSuggestions(true);
        setSearchMessage(
          'Multiple consumers share this mobile number. Tap the correct one.'
        );
        return;
      }
      toast.error(
        'No consumer found for this mobile number. Check the number or switch to Consumer No.'
      );
      return;
    }

    if (entriesRef.current.some((e) => numberKey(e.consumer_number) === cleanKey)) {
      toast.error('Consumer number already added');
      return;
    }

    if (suggestions.length > 0) {
      const exactMatch = suggestions.find(
        (s) => numberKey(s.consumer_number) === numberKey(cleanInput)
      );
      if (exactMatch) {
        handleSelectSuggestion(exactMatch);
        return;
      }
    }

    const match = await matchConsumerWithDatabase(cleanInput);
    if (!targetMatches()) return;

    // The scanner may have added this number while the lookup was running.
    if (entriesRef.current.some((e) => numberKey(e.consumer_number) === cleanKey)) {
      toast.error('Consumer number already added');
      return;
    }

    if (match.found) {
      if (entriesRef.current.some((e) => numberKey(e.consumer_number) === numberKey(match.consumer_number))) {
        toast.error(`Consumer #${match.consumer_number} is already added`);
        return;
      }

      const otherClaimant = crossAgentClaimedMap[numberKey(match.consumer_number)] || crossAgentClaimedMap[numberKey(cleanInput)];
      if (otherClaimant) {
        const notice = formatDuplicateClaimNotice(otherClaimant, reportDate);
        toast.error(
          `🚨 DOUBLE BILL ALERT! #${match.consumer_number} was ${notice.shortNotice}!`,
          { duration: 8000, id: 'duplicate-alert' }
        );
      }

      setEntries((prev) => [
        ...prev,
        {
          consumer_id: match.consumer_id,
          consumer_number: match.consumer_number,
          consumer_name: match.consumer_name,
          address: match.address,
          mobile: match.mobile,
          found: true,
          source: 'local',
          cylinder_type: '14.2KG_STD',
          payment_mode: isBpclOnlineBill(match.consumer_number) ? 'UPI' : 'CASH',
          bpcl_paid: isBpclOnlineBill(match.consumer_number),
          empty_collected: true,
          scanned_at: new Date().toISOString(),
          duplicate_of_agent: otherClaimant ? otherClaimant.agentName : undefined,
          duplicate_claimed_date: otherClaimant ? otherClaimant.date : undefined,
        },
      ]);
      setHasUnsavedChanges(true);
      setSingleInput('');
      setShowSuggestions(false);
      toast.success(`Added #${match.consumer_number} (${match.consumer_name})`);
      return;
    }

    const otherClaimantUnverified = crossAgentClaimedMap[numberKey(cleanInput)];
    if (otherClaimantUnverified) {
      const notice = formatDuplicateClaimNotice(otherClaimantUnverified, reportDate);
      toast.error(
        `🚨 DOUBLE BILL ALERT! #${cleanInput} was ${notice.shortNotice}!`,
        { duration: 8000, id: 'duplicate-alert' }
      );
    }

    // Unmatched: Add as unverified manual entry
    setEntries((prev) => [
      ...prev,
      {
        consumer_number: cleanInput,
        consumer_name: 'Unverified / Manual Entry',
        address: 'Not in master database',
        mobile: '',
        found: false,
        source: 'manual',
        cylinder_type: '14.2KG_STD',
        payment_mode: isBpclOnlineBill(cleanInput) ? 'UPI' : 'CASH',
        bpcl_paid: isBpclOnlineBill(cleanInput),
        empty_collected: true,
        scanned_at: new Date().toISOString(),
        duplicate_of_agent: otherClaimantUnverified ? otherClaimantUnverified.agentName : undefined,
        duplicate_claimed_date: otherClaimantUnverified ? otherClaimantUnverified.date : undefined,
      },
    ]);
    setHasUnsavedChanges(true);
    setSingleInput('');
    setShowSuggestions(false);
    toast(`Consumer number #${cleanInput} not found in data. Added as typed.`, { icon: 'ℹ️' });
  };

  // 11. Bulk Process Numbers
  const handleProcessBulkInput = async () => {
    if (!rawInput.trim()) {
      toast.error('Please enter consumer numbers');
      return;
    }

    // The verification query can take a moment; bind the result to the list it
    // was started for so a boy/date switch cannot absorb these numbers.
    const targetNorm = selectedBoyRef.current?.name.trim().toUpperCase() || '';
    const targetDate = reportDateRef.current;
    const targetMatches = () =>
      (selectedBoyRef.current?.name.trim().toUpperCase() || '') === targetNorm &&
      reportDateRef.current === targetDate;

    setIsProcessing(true);
    try {
      const parsedNumbers = rawInput
        .split(/[\s,\n;]+/)
        // Keep digits only: pasting a copied line such as "Cons No: 20365944"
        // used to add junk entries ("ConsNo20365944", "No").
        .map((num) => num.replace(/[^0-9]/g, '').trim())
        .filter((num) => num.length > 0);

      if (parsedNumbers.length === 0) {
        toast.error('No valid consumer numbers found');
        setIsProcessing(false);
        return;
      }

      const existingKeys = new Set(
        entries.map((e) => numberKey(e.consumer_number)).filter(Boolean)
      );
      // De-duplicate on the normalized key too, so "0117231569" and
      // "117231569" (or a dot-matrix OCR variant) cannot both be added.
      const seenKeys = new Set<string>();
      let uniqueNewNumbers = parsedNumbers.filter((num) => {
        const key = numberKey(num);
        if (!key || existingKeys.has(key) || seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });

      if (uniqueNewNumbers.length === 0) {
        toast.error('All entered consumer numbers are already in the list');
        setIsProcessing(false);
        return;
      }

      const localMatches = await db.consumers
        .where('consumer_number')
        .anyOfIgnoreCase(uniqueNewNumbers)
        .toArray();

      if (!targetMatches()) {
        toast('Delivery boy/date changed — the pasted numbers were not added.', {
          icon: 'ℹ️',
        });
        return;
      }

      // A scan may have added one of these numbers while the query was running.
      const keysNow = new Set(
        entriesRef.current
          .map((e) => numberKey(e.consumer_number))
          .filter(Boolean)
      );
      uniqueNewNumbers = uniqueNewNumbers.filter(
        (num) => !keysNow.has(numberKey(num))
      );
      if (uniqueNewNumbers.length === 0) {
        toast.error('All entered consumer numbers are already in the list');
        return;
      }

      const resolvedMap = new Map<string, ItemEntry>();
      localMatches.forEach((match) => {
        resolvedMap.set(numberKey(match.consumer_number), {
          consumer_id: match.id,
          consumer_number: match.consumer_number,
          consumer_name: match.consumer_name,
          address: match.address,
          mobile: match.mobile,
          found: true,
          source: 'local',
          cylinder_type: match.cylinder_type === '10KG_LITE' ? '10KG_LITE' : (match.cylinder_type as string) === '19KG_COMM' ? '19KG_COMM' : '14.2KG_STD',
          payment_mode: isBpclOnlineBill(match.consumer_number) ? 'UPI' : 'CASH',
          bpcl_paid: isBpclOnlineBill(match.consumer_number),
          empty_collected: true,
          scanned_at: new Date().toISOString(),
        });
      });

      const finalResolved: ItemEntry[] = uniqueNewNumbers.map((num) => {
        const found = resolvedMap.get(numberKey(num));
        const otherClaimant = crossAgentClaimedMap[numberKey(num)];
        if (found) {
          return {
            ...found,
            duplicate_of_agent: otherClaimant ? otherClaimant.agentName : undefined,
            duplicate_claimed_date: otherClaimant ? otherClaimant.date : undefined,
          };
        }

        return {
          consumer_number: num,
          consumer_name: 'Consumer Record Not Found',
          found: false,
          source: 'manual',
          cylinder_type: '14.2KG_STD',
          payment_mode: isBpclOnlineBill(num) ? 'UPI' : 'CASH',
          bpcl_paid: isBpclOnlineBill(num),
          empty_collected: true,
          scanned_at: new Date().toISOString(),
          duplicate_of_agent: otherClaimant ? otherClaimant.agentName : undefined,
          duplicate_claimed_date: otherClaimant ? otherClaimant.date : undefined,
        };
      });

      const duplicatesInBulk = finalResolved.filter((e) => e.duplicate_of_agent);
      if (duplicatesInBulk.length > 0) {
        const firstDup = duplicatesInBulk[0];
        const [y, m, d] = (firstDup.duplicate_claimed_date || '').split('-');
        const dateText = d && m && y ? ` on ${d}-${m}-${y}` : '';
        toast.error(
          `🚨 DOUBLE BILL ALERT: ${duplicatesInBulk.length} bill(s) in this bulk list were ALREADY GIVEN in the last 7 days (e.g. #${firstDup.consumer_number} by ${firstDup.duplicate_of_agent}${dateText})!`,
          { duration: 9000, id: 'bulk-duplicate-scam' }
        );
      }

      setEntries((prev) => [...prev, ...finalResolved]);
      setHasUnsavedChanges(true);
      setRawInput('');

      const verifiedCount = finalResolved.filter((e) => e.found).length;
      toast.success(`Added ${finalResolved.length} entries (${verifiedCount} verified)`);
    } catch (err) {
      console.error('Error processing bulk numbers:', err);
      toast.error('Failed to process numbers');
    } finally {
      setIsProcessing(false);
    }
  };

  // 12. Camera Scanner Auto-Scanned Callback
  const handleConsumerAutoScanned = (scannedItem: {
    consumer_id?: string;
    consumer_number: string;
    consumer_name: string;
    address?: string;
    mobile?: string;
    found: boolean;
    duplicate_of_agent?: string;
    duplicate_claimed_date?: string;
  }) => {
    const owner = scannerOwnerRef.current;
    const currentAgent = selectedBoyRef.current?.name.trim().toUpperCase() || '';
    if (
      !owner ||
      owner.date !== reportDateRef.current ||
      owner.agent !== currentAgent
    ) {
      toast.error(
        'Bill ignored: the delivery boy/date changed while the scan was processing.',
        { id: 'scan-owner-changed' }
      );
      return;
    }

    const otherClaimant = scannedItem.duplicate_of_agent
      ? { agentName: scannedItem.duplicate_of_agent, date: scannedItem.duplicate_claimed_date }
      : crossAgentClaimedMap[numberKey(scannedItem.consumer_number)];

    setEntries((prev) => {
      const scannedKey = numberKey(scannedItem.consumer_number);
      const existingIdx = prev.findIndex((e) => numberKey(e.consumer_number) === scannedKey);
      if (existingIdx !== -1) {
        if (!prev[existingIdx].found && scannedItem.found) {
          const updated = [...prev];
          updated[existingIdx] = {
            ...updated[existingIdx],
            consumer_id: scannedItem.consumer_id || updated[existingIdx].consumer_id,
            consumer_name: scannedItem.consumer_name,
            address: scannedItem.address || updated[existingIdx].address,
            mobile: scannedItem.mobile || updated[existingIdx].mobile,
            found: true,
            source: 'local',
            duplicate_of_agent: otherClaimant ? otherClaimant.agentName : updated[existingIdx].duplicate_of_agent,
            duplicate_claimed_date: otherClaimant ? otherClaimant.date : updated[existingIdx].duplicate_claimed_date,
          };
          return updated;
        }
        return prev;
      }

      return [
        ...prev,
        {
          consumer_id: scannedItem.consumer_id,
          consumer_number: scannedItem.consumer_number,
          consumer_name: scannedItem.consumer_name,
          address: scannedItem.address,
          mobile: scannedItem.mobile,
          found: scannedItem.found,
          source: 'camera',
          cylinder_type: '14.2KG_STD',
          payment_mode: isBpclOnlineBill(scannedItem.consumer_number) ? 'UPI' : 'CASH',
          bpcl_paid: isBpclOnlineBill(scannedItem.consumer_number),
          empty_collected: true,
          scanned_at: new Date().toISOString(),
          duplicate_of_agent: otherClaimant ? otherClaimant.agentName : undefined,
          duplicate_claimed_date: otherClaimant ? otherClaimant.date : undefined,
        },
      ];
    });

    setHasUnsavedChanges(true);
  };

  // 13. Item Actions (Interactive Toggles Directly on Cards)
  // Resolve the entry by its normalized consumer number at update time, not by
  // the render-time index: a background list refresh between render and tap
  // could otherwise change which bill the toggle edits.
  const handleToggleCylinder = (consumerNumber: string) => {
    const key = numberKey(consumerNumber);
    setEntries((prev) => {
      const idx = prev.findIndex((e) => numberKey(e.consumer_number) === key);
      if (idx === -1) return prev;
      const updated = [...prev];
      const cur = updated[idx].cylinder_type;
      const types: ('14.2KG_STD' | '10KG_LITE' | '19KG_COMM')[] = ['14.2KG_STD', '10KG_LITE', '19KG_COMM'];
      const nextIdx = (types.indexOf(cur) + 1) % types.length;
      updated[idx] = { ...updated[idx], cylinder_type: types[nextIdx] };
      return updated;
    });
    setHasUnsavedChanges(true);
  };

  const handleTogglePayment = (consumerNumber: string) => {
    const key = numberKey(consumerNumber);
    setEntries((prev) => {
      const idx = prev.findIndex((e) => numberKey(e.consumer_number) === key);
      if (idx === -1) return prev;
      const updated = [...prev];
      const cur = updated[idx].payment_mode;
      const modes: ('CASH' | 'UPI' | 'DUE')[] = ['CASH', 'UPI', 'DUE'];
      const nextIdx = (modes.indexOf(cur) + 1) % modes.length;
      updated[idx] = { ...updated[idx], payment_mode: modes[nextIdx] };
      return updated;
    });
    setHasUnsavedChanges(true);
  };

  const handleToggleEmpty = (consumerNumber: string) => {
    const key = numberKey(consumerNumber);
    setEntries((prev) => {
      const idx = prev.findIndex((e) => numberKey(e.consumer_number) === key);
      if (idx === -1) return prev;
      const updated = [...prev];
      updated[idx] = { ...updated[idx], empty_collected: !updated[idx].empty_collected };
      return updated;
    });
    setHasUnsavedChanges(true);
  };

  const handleRemoveEntry = async (consumerNumber: string) => {
    if (!selectedBoy) return;

    // Bind this action to the list the operator clicked. The inline unlock
    // prompt and any earlier write can take seconds; switching boy/date in the
    // meantime must never write this boy's list into another report.
    const targetBoy = selectedBoy;
    const targetDate = reportDate;
    const targetNorm = targetBoy ? targetBoy.name.trim().toUpperCase() : '';
    const targetMatches = () =>
      reportDateRef.current === targetDate &&
      (selectedBoyRef.current?.name.trim().toUpperCase() || '') === targetNorm;

    // A locked past date must be unlocked before the delete can reach the
    // database. Do it inline so the trash icon works without hunting for the
    // banner.
    const canEdit = await ensureDayUnlockedForEdit('delete this bill');
    if (!canEdit) return;
    if (!targetMatches()) return;

    // Serialize explicit replace writes. Two deletes racing with `replace`
    // could otherwise re-add each other's bill on the server.
    const pendingExplicit = explicitWritePromiseRef.current;
    if (pendingExplicit) {
      try {
        await pendingExplicit;
      } catch (_) {}
      if (!targetMatches()) return;
    }

    const removeKey = numberKey(consumerNumber);
    const current = entriesRef.current;
    const itemToRemove = current.find(
      (e) => numberKey(e.consumer_number) === removeKey
    );
    if (!itemToRemove) return;

    const updated = current.filter(
      (e) => numberKey(e.consumer_number) !== removeKey
    );
    setEntries(updated);
    // Optimistic UI only. hasUnsavedChanges stays false: this write is an
    // explicit replace, not a merge.
    setHasUnsavedChanges(false);

    if (!selectedBoy) {
      toast.success(`Removed #${itemToRemove.consumer_number}`);
      return;
    }

    const normName = selectedBoy.name.trim().toUpperCase();

    // The restore path below must only touch the list it was opened from. If
    // the operator switched boy/date while the delete was saving, injecting the
    // old bill would contaminate the new list.
    const isSameContext = () =>
      reportDateRef.current === reportDate &&
      selectedBoyRef.current?.name.trim().toUpperCase() === normName &&
      entriesContextRef.current?.date === reportDate &&
      entriesContextRef.current?.agent === normName;

    // Cancel the pending debounce before the replace, otherwise a merge save
    // can run concurrently and re-add the bill from the old cloud copy.
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }

    const payload = {
      report_date: reportDate,
      agent_id: selectedBoy.id,
      agent_name: selectedBoy.name,
      entries: updated as any,
      scanned_by_staff: localStorage.getItem('bgcls_agent_name') || 'Staff',
      supervisor_phone: supervisorPhone,
      sender_session_id: sessionClientIdRef.current,
      mode: 'replace' as const,
    };

    // Mark the data as changing before the write starts so any in-flight list
    // read discards its pre-delete snapshot.
    explicitWriteSeqRef.current += 1;

    const deletePromise = (async () => {
      const result = await saveDayEndReportToDatabase(payload);
      if (!result.success) return result;

      // Verify against the authoritative row: a partial write (report failed,
      // settlement succeeded) used to look successful and the bill reappeared
      // on the next reload.
      const verify = await fetchDayEndReportForAgent(
        reportDate,
        selectedBoy.name,
        selectedBoy.id
      );
      const stillThere = (verify?.entries || []).some(
        (e: any) => numberKey(e.consumer_number) === removeKey
      );
      if (stillThere) {
        // One retry, then report the truth instead of silently "deleting".
        const retry = await saveDayEndReportToDatabase(payload);
        if (!retry.success) return retry;
        const verifyAgain = await fetchDayEndReportForAgent(
          reportDate,
          selectedBoy.name,
          selectedBoy.id
        );
        if (
          (verifyAgain?.entries || []).some(
            (e: any) => numberKey(e.consumer_number) === removeKey
          )
        ) {
          return {
            success: false,
            error: 'The database did not remove this bill. Please try again.',
          };
        }
      }
      return result;
    })();

    explicitWritePromiseRef.current = deletePromise;

    try {
      const result = await deletePromise;
      if (!result.success) {
        // Put the bill back so the screen always matches the database.
        if (isSameContext()) {
          setEntries((prev) =>
            prev.some((e) => numberKey(e.consumer_number) === removeKey)
              ? prev
              : [itemToRemove, ...prev]
          );
          setHasUnsavedChanges(true);
        }
        toast.error(
          result.error ||
            `Could not delete #${itemToRemove.consumer_number}. It was restored so nothing is lost.`
        );
        return;
      }

      lastSavedSignatureRef.current = {
        date: reportDate,
        agent: normName,
        signature: dayEndEntrySignature(updated),
      };

      // Keep the local draft in sync with the deletion.
      try {
        const draftKey = getWorkingDraftKey(reportDate, normName);
        if (updated.length === 0) {
          localStorage.removeItem(draftKey);
        } else {
          localStorage.setItem(draftKey, JSON.stringify({
            entries: updated,
            timestamp: Date.now(),
            date: reportDate,
            agent: normName,
          }));
        }
      } catch (_) {}

      const nowFormatted = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (isSameContext()) {
        setLastSavedTime(nowFormatted);
      }

      // Update roster summaries immediately in React state
      if (reportDateRef.current === reportDate) {
        setRosterSummaries((prev) => ({
          ...prev,
          [normName]: {
            ...prev[normName],
            report_date: reportDate,
            agent_id: selectedBoy.id,
            agent_name: selectedBoy.name,
            total_deliveries: updated.length,
            domestic_14kg: updated.filter((e) => e.cylinder_type === '14.2KG_STD').length,
            composite_10kg: updated.filter((e) => e.cylinder_type === '10KG_LITE').length,
            commercial_19kg: updated.filter((e) => e.cylinder_type === '19KG_COMM').length,
            empties_collected: updated.filter((e) => e.empty_collected).length,
            cash_count: updated.filter((e) => e.payment_mode === 'CASH').length,
            upi_count: updated.filter((e) => e.payment_mode === 'UPI').length,
            due_count: updated.filter((e) => e.payment_mode === 'DUE').length,
            entries: [...updated],
            updated_at: new Date().toISOString(),
          },
        }));
      }

      // Background refresh only: the deletion is already saved and verified.
      invalidatePast7DaysCache();
      void loadRosterData(reportDate, true);

      toast.success(`Removed #${itemToRemove.consumer_number} & synced to database!`);
    } catch (err: any) {
      if (isSameContext()) {
        setEntries((prev) =>
          prev.some((e) => numberKey(e.consumer_number) === removeKey)
            ? prev
            : [itemToRemove, ...prev]
        );
        setHasUnsavedChanges(true);
      }
      toast.error(
        `Could not delete #${itemToRemove.consumer_number}: ${err?.message || 'network error'}. It was restored.`
      );
    } finally {
      if (explicitWritePromiseRef.current === deletePromise) {
        explicitWritePromiseRef.current = null;
        if (reloadAfterExplicitRef.current) {
          reloadAfterExplicitRef.current = false;
          const boy = selectedBoyRef.current;
          if (boy) void loadBillsForSelectedBoy(boy, reportDateRef.current);
        }
      }
    }
  };

  // Edit the "total bills" (morning load) for a delivery boy. Stored in its
  // own settlement column so Day End saves cannot overwrite it with the
  // number of bills scanned so far.
  const handleEditSettlementLoad = async (boy: DeliveryBoy) => {
    const norm = boy.name.trim().toUpperCase();
    const info = settlementLoadsMap[norm];
    const currentTarget =
      info?.load_target != null && info.load_target > 0
        ? info.load_target
        : Number(info?.supplied_cylinders || 0);

    const input = window.prompt(
      `Total bills (morning load) for ${boy.name} on ${reportDate}:\n\n` +
        `Enter the total number of bills given to this boy.\n` +
        `Leave blank and press OK to clear it.`,
      currentTarget > 0 ? String(currentTarget) : ''
    );
    if (input === null) return;

    const trimmed = input.trim();
    const parsed = trimmed === '' ? null : Number(trimmed);
    if (
      parsed !== null &&
      (!Number.isInteger(parsed) || parsed < 0)
    ) {
      toast.error('Enter a valid whole number of bills (0 or more).');
      return;
    }

    const canEdit = await ensureDayUnlockedForEdit('change the total bills');
    if (!canEdit) return;

    const result = await setSettlementLoadTarget({
      report_date: reportDate,
      agent_id: boy.id,
      agent_name: boy.name,
      load_target: parsed,
      sender_session_id: sessionClientIdRef.current,
    });

    if (!result.success) {
      toast.error(result.error || `Could not save total bills for ${boy.name}`);
      return;
    }

    // A late save for the previous date must not overwrite the load map now
    // displayed for another date.
    if (reportDateRef.current !== reportDate) return;

    setSettlementLoadsMap((prev) => ({
      ...prev,
      [norm]: {
        supplied_cylinders: Number(prev[norm]?.supplied_cylinders || 0),
        load_target: result.load_target,
        cash_cylinders: Number(prev[norm]?.cash_cylinders || 0),
        online_cylinders: Number(prev[norm]?.online_cylinders || 0),
        upi_cylinders: Number(prev[norm]?.upi_cylinders || 0),
        due_cylinders: Number(prev[norm]?.due_cylinders || 0),
      },
    }));

    if (result.load_target === null) {
      toast.success(`Cleared total bills for ${boy.name}`);
    } else {
      toast.success(`Total bills for ${boy.name} set to ${result.load_target}`);
    }
  };

  // Clear every bill for the active delivery boy (replace-mode, verified).
  const handleClearAllEntries = async () => {
    if (!selectedBoy || entriesRef.current.length === 0) return;

    const targetBoy = selectedBoy;
    const targetDate = reportDate;
    const targetNorm = targetBoy.name.trim().toUpperCase();
    const targetMatches = () =>
      reportDateRef.current === targetDate &&
      (selectedBoyRef.current?.name.trim().toUpperCase() || '') === targetNorm;

    if (!window.confirm(`Clear all bills for ${targetBoy.name}?`)) return;

    // A locked past day must be unlocked before a replace write.
    if (!(await ensureDayUnlockedForEdit('clear all bills'))) return;
    if (!targetMatches()) return;

    // Serialize with any delete already saving, then re-check the selection.
    const pendingExplicit = explicitWritePromiseRef.current;
    if (pendingExplicit) {
      try {
        await pendingExplicit;
      } catch (_) {}
      if (!targetMatches()) return;
    }

    // The list may have changed while waiting for the unlock/write.
    if (entriesRef.current.length === 0) return;

    const previousEntries = entriesRef.current;
    const normName = targetNorm;

    // Restoring the cleared list must not inject it into a different boy/date
    // if the operator switches while the clear is saving.
    const isSameContext = () =>
      reportDateRef.current === reportDate &&
      selectedBoyRef.current?.name.trim().toUpperCase() === normName &&
      entriesContextRef.current?.date === reportDate &&
      entriesContextRef.current?.agent === normName;

    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }

    setEntries([]);
    setHasUnsavedChanges(false);

    explicitWriteSeqRef.current += 1;
    const clearPromise = saveDayEndReportToDatabase({
      report_date: reportDate,
      agent_id: selectedBoy.id,
      agent_name: selectedBoy.name,
      entries: [],
      scanned_by_staff: localStorage.getItem('bgcls_agent_name') || 'Staff',
      supervisor_phone: supervisorPhone,
      sender_session_id: sessionClientIdRef.current,
      mode: 'replace',
    });
    explicitWritePromiseRef.current = clearPromise;

    try {
      const result = await clearPromise;
      if (!result.success) {
        if (isSameContext()) {
          setEntries(previousEntries);
          setHasUnsavedChanges(true);
        }
        toast.error(result.error || 'Could not clear the bills. Nothing was removed.');
        return;
      }

      lastSavedSignatureRef.current = {
        date: reportDate,
        agent: normName,
        signature: dayEndEntrySignature([]),
      };

      try {
        localStorage.removeItem(getWorkingDraftKey(reportDate, normName));
      } catch (_) {}

      if (isSameContext()) {
        setLastSavedTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        setHasUnsavedChanges(false);
      }

      if (reportDateRef.current === reportDate) {
        setRosterSummaries((prev) => ({
          ...prev,
          [normName]: {
            ...prev[normName],
            report_date: reportDate,
            agent_id: selectedBoy.id,
            agent_name: selectedBoy.name,
            total_deliveries: 0,
            domestic_14kg: 0,
            composite_10kg: 0,
            commercial_19kg: 0,
            empties_collected: 0,
            cash_count: 0,
            upi_count: 0,
            due_count: 0,
            entries: [],
            updated_at: new Date().toISOString(),
          },
        }));
      }

      invalidatePast7DaysCache();
      void loadRosterData(reportDate, true);
      toast.success(`Cleared all bills for ${selectedBoy.name} & updated database!`);
    } catch (err: any) {
      if (isSameContext()) {
        setEntries(previousEntries);
        setHasUnsavedChanges(true);
      }
      toast.error(`Could not clear the bills: ${err?.message || 'network error'}`);
    } finally {
      if (explicitWritePromiseRef.current === clearPromise) {
        explicitWritePromiseRef.current = null;
        if (reloadAfterExplicitRef.current) {
          reloadAfterExplicitRef.current = false;
          const boy = selectedBoyRef.current;
          if (boy) void loadBillsForSelectedBoy(boy, reportDateRef.current);
        }
      }
    }
  };

  // 14. Optional WhatsApp Sharing (Secondary)
  const handleShareWhatsApp = () => {
    if (entries.length === 0 || !selectedBoy) {
      toast.error('No bills to share');
      return;
    }

    const [year, month, day] = reportDate.split('-');
    const dateFormatted = `${day}/${month}/${year}`;

    let text = `📦 *BHARAT GAS - DELIVERY BILLS REPORT*\n`;
    text += `👤 *Delivery Boy:* ${selectedBoy.name}\n`;
    text += `📅 *Date:* ${dateFormatted}\n`;
    text += `📊 *Total Bills Scanned:* ${entries.length}\n`;
    text += `🔹 Domestic 14.2kg: ${kpis.count14kg} | 10kg Lite: ${kpis.count10kg} | 19kg Comm: ${kpis.count19kg}\n`;
    text += `💵 Cash: ${kpis.cashCount} | 🌐 Online: ${kpis.upiCount} | ⏳ Due: ${kpis.dueCount} | 🔄 Empties: ${kpis.emptiesCollected}\n\n`;

    text += `*Bills List:*\n`;
    entries.forEach((item, index) => {
      const typeLabel = item.cylinder_type === '10KG_LITE' ? '[10kg]' : item.cylinder_type === '19KG_COMM' ? '[19kg]' : '[14.2kg]';
      text += `${index + 1}. #${item.consumer_number} - ${item.consumer_name} ${typeLabel} (${item.payment_mode === 'UPI' ? 'Online' : item.payment_mode})\n`;
    });

    const cleanPhone = supervisorPhone.replace(/[^0-9]/g, '');
    const encoded = encodeURIComponent(text);
    window.open(`https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encoded}`, '_blank');
  };

  // 15. Copy Raw CSV Numbers
  const handleCopyCsvNumbers = async () => {
    if (entries.length === 0) {
      toast.error('No numbers to copy');
      return;
    }
    const csv = entries.map((e) => e.consumer_number).join(',');
    try {
      await navigator.clipboard.writeText(csv);
    } catch (_) {
      // Older Android WebViews have no async Clipboard API on insecure
      // contexts; fall back to the legacy selection copy.
      const textarea = document.createElement('textarea');
      textarea.value = csv;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(textarea);
      }
    }
    setCopiedCsv(true);
    toast.success('Copied CSV numbers!');
    setTimeout(() => setCopiedCsv(false), 2000);
  };

  // Copy ALL bill numbers for the selected date (every delivery boy) as one
  // comma-separated line, e.g. 104591631,44658332,71682915
  // Uses the roster already in memory plus the current in-memory list, so it
  // does not need another network download.
  const handleCopyAllBillsCsv = async () => {
    const byBoy = new Map<string, { name: string; entries: DayEndEntry[] }>();
    for (const [norm, summary] of Object.entries(rosterSummaries)) {
      byBoy.set(norm, {
        name: summary.agent_name || norm,
        entries: Array.isArray(summary.entries) ? summary.entries : [],
      });
    }
    // The open boy may have bills that were just scanned and are not in the
    // last roster snapshot yet. Prefer the in-memory list for that boy.
    if (selectedBoy) {
      byBoy.set(selectedBoy.name.trim().toUpperCase(), {
        name: selectedBoy.name,
        entries,
      });
    }

    const numbers: string[] = [];
    const boys = [...byBoy.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const boy of boys) {
      for (const entry of boy.entries) {
        const number = String(entry.consumer_number || '').trim();
        if (number) numbers.push(number);
      }
    }

    if (numbers.length === 0) {
      toast.error(`No bills recorded for ${reportDate} yet.`);
      return;
    }

    const csv = numbers.join(',');

    try {
      await navigator.clipboard.writeText(csv);
    } catch (_) {
      // Older Android WebViews have no Clipboard API on insecure contexts.
      const textarea = document.createElement('textarea');
      textarea.value = csv;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } finally {
        document.body.removeChild(textarea);
      }
    }

    setCopiedAllCsv(true);
    toast.success(
      `Copied ${numbers.length} bill number${numbers.length === 1 ? '' : 's'} for ${reportDate}`
    );
    setTimeout(() => setCopiedAllCsv(false), 2500);
  };

  // Filtered deliveries for list view
  const displayedEntries = useMemo(() => {
    return entries.filter((item) => {
      if (listFilterTab === 'UNVERIFIED' && item.found) return false;
      if (!listSearchQuery.trim()) return true;
      const q = listSearchQuery.trim().toLowerCase();
      return (
        item.consumer_number.toLowerCase().includes(q) ||
        item.consumer_name.toLowerCase().includes(q) ||
        (item.mobile && item.mobile.toLowerCase().includes(q)) ||
        (item.address && item.address.toLowerCase().includes(q))
      );
    });
  }, [entries, listFilterTab, listSearchQuery]);

  // Filtered delivery boys for dropdown (active boys first, archived and no-supply boys at bottom)
  const filteredBoys = useMemo(() => {
    let list = deliveryBoys;
    if (boySearchQuery.trim()) {
      const q = boySearchQuery.trim().toLowerCase();
      list = deliveryBoys.filter((b) => b.name.toLowerCase().includes(q) || b.username.toLowerCase().includes(q));
    }
    return [...list].sort((a, b) => {
      const aNorm = a.name.trim().toUpperCase();
      const bNorm = b.name.trim().toUpperCase();
      const aDown = archivedBoyNames.has(aNorm) || noSupplyBoyNames.has(aNorm);
      const bDown = archivedBoyNames.has(bNorm) || noSupplyBoyNames.has(bNorm);
      if (aDown && !bDown) return 1;
      if (!aDown && bDown) return -1;
      return 0;
    });
  }, [deliveryBoys, boySearchQuery, archivedBoyNames, noSupplyBoyNames]);

  // Render single delivery boy card (used in Active list, Archived downside list, and No-Supply downside list)
  const renderDeliveryBoyCard = (
    boy: DeliveryBoy,
    index: number,
    isArchived: boolean = false,
    isNoSupply: boolean = false
  ) => {
    const normName = boy.name.trim().toUpperCase();
    const summary = rosterSummaries[normName];
    const hasBills = summary && summary.total_deliveries > 0;
    const scamInfo = boyScamStats[normName] || { scamCount: 0, duplicateWith: [] };
    const hasScams = scamInfo.scamCount > 0;

    const bpcl = bpclReportsMap[normName];
    const isCheckedDone = bpcl?.checked_done ?? false;
    const pendingCount = bpcl?.pending_bills?.length || 0;
    const onlineCount = bpcl?.online_bills?.length || 0;
    // How many of the BPCL online bills are actually present in this boy's
    // Day End list (e.g. 11/11 online).
    const onlineTotal = onlineCount;
    const onlineNumbers = new Set(
      (bpcl?.online_bills || []).map((bill) => numberKey(bill.consumer_number))
    );
    const onlineAdded =
      onlineTotal > 0 && summary?.entries
        ? summary.entries.filter((entry) =>
            onlineNumbers.has(numberKey(entry.consumer_number))
          ).length
        : 0;
    const onlineDelivered = Math.min(onlineAdded, onlineTotal);

    const loadInfo = settlementLoadsMap[normName];
    const loadTarget = Number(loadInfo?.load_target ?? 0);
    const loadSupplied = loadTarget > 0 ? loadTarget : Number(loadInfo?.supplied_cylinders || 0);
    const billCount = Number(summary?.total_deliveries || 0);
    const missingBills = loadSupplied > 0 ? Math.max(0, loadSupplied - billCount) : 0;
    const extraBills = loadSupplied > 0 ? Math.max(0, billCount - loadSupplied) : 0;

    // 1. Scanned bills of delivery boys should be green as before!
    // 2. Checked done with pending bills -> amber warning with big alert banner
    // 3. Checked done with 0 pending bills -> verified emerald/teal
    // 4. Zero bills recorded -> clean neutral slate
    // 5. Archived card -> clean neutral muted slate/emerald with clear archived indication
    // 6. No-Supply card -> soft muted slate-rose dashed border indicating non-supplying today
    const cardStyle = isNoSupply
      ? 'bg-rose-50/40 border border-dashed border-rose-200 hover:bg-rose-50/70 shadow-none opacity-85'
      : isArchived
      ? 'bg-slate-100/80 border border-slate-300 hover:bg-slate-100 shadow-none'
      : hasScams
      ? 'bg-rose-50/95 border-2 border-rose-400 hover:bg-rose-100/90 shadow-sm shadow-rose-500/10'
      : isCheckedDone && pendingCount > 0
      ? 'bg-gradient-to-r from-amber-50/95 via-orange-50/80 to-amber-50/95 border-2 border-amber-400 shadow-md shadow-amber-500/15 ring-1 ring-amber-300 hover:bg-amber-100/90'
      : isCheckedDone && pendingCount === 0
      ? 'bg-gradient-to-r from-emerald-50/90 via-teal-50/80 to-emerald-50/90 border-2 border-emerald-500 shadow-sm shadow-emerald-500/10 hover:border-emerald-600 hover:bg-emerald-100/90'
      : hasBills
      ? 'bg-emerald-50/60 border-2 border-emerald-300 hover:bg-emerald-50 hover:border-emerald-400 shadow-xs'
      : 'bg-slate-50/70 border border-slate-200 hover:bg-slate-100';

    const avatarStyle = isNoSupply
      ? 'bg-slate-200 text-rose-700 font-bold border border-rose-200'
      : isArchived
      ? 'bg-slate-300 text-slate-700 font-bold'
      : hasScams
      ? 'bg-gradient-to-br from-rose-600 to-red-700 text-white shadow-md'
      : isCheckedDone && pendingCount > 0
      ? 'bg-gradient-to-br from-amber-500 to-amber-600 text-slate-950 font-black shadow-md'
      : hasBills
      ? 'bg-emerald-600 text-white font-black shadow-sm'
      : 'bg-slate-200 text-slate-600 font-bold';

    return (
      <div
        key={boy.id || boy.name}
        onClick={() => handleSelectBoy(boy)}
        className={`p-3 sm:p-3.5 rounded-2xl border transition-all cursor-pointer flex flex-col gap-2.5 ${cardStyle}`}
      >
        {/* TOP ROW: Avatar + Name + Main Count Badge + Primary Action Button */}
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 flex items-center gap-2.5">
            <div className={`w-9 h-9 rounded-xl flex items-center justify-center font-black text-sm shrink-0 shadow-sm ${avatarStyle}`}>
              {index + 1}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <h3 className="font-bold text-sm text-slate-900 truncate">{boy.name}</h3>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleEditSettlementLoad(boy);
                  }}
                  title="Edit total bills (morning load)"
                  className={`text-[10px] font-black px-2 py-0.5 rounded-full shadow-xs inline-flex items-center gap-1 active:scale-95 transition-transform ${
                    hasBills
                      ? hasScams
                        ? 'bg-slate-800 text-white'
                        : 'bg-emerald-600 text-white'
                      : 'bg-slate-200 text-slate-600'
                  }`}
                >
                  {billCount}{loadSupplied > 0 ? `/${loadSupplied}` : ''} Bills
                  <Pencil className="w-2.5 h-2.5 opacity-80" />
                </button>
                {onlineTotal > 0 && (
                  <span className="text-[10px] font-black bg-indigo-100 text-indigo-800 border border-indigo-300 px-2 py-0.5 rounded-full">
                    🌐 {onlineDelivered}/{onlineTotal} Online
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Primary View/Scan Button (prominent thumb target on mobile) */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleSelectBoy(boy);
              }}
              className={`font-bold px-3 py-1.5 rounded-xl text-xs border shadow-xs flex items-center gap-1 transition-all active:scale-95 ${
                hasScams
                  ? 'bg-rose-600 hover:bg-rose-700 text-white border-rose-600 shadow-sm shadow-rose-600/30'
                  : 'bg-white hover:bg-blue-50 text-blue-700 border-blue-200'
              }`}
            >
              <span>{hasScams ? 'Inspect' : hasBills ? 'View / Edit' : 'Scan'}</span>
              <ChevronRight className={`w-3.5 h-3.5 ${hasScams ? 'text-white' : 'text-blue-500'}`} />
            </button>
          </div>
        </div>

        {/* STATUS BADGES & METRICS SECTION */}
        <div className="pl-0 sm:pl-[46px] space-y-1.5">
          {/* Status Badges Row */}
          <div className="flex items-center gap-1.5 flex-wrap">
            {isNoSupply && (
              <span className="text-[10px] font-black bg-rose-100 text-rose-800 border border-rose-300 px-2 py-0.5 rounded-full flex items-center gap-1 shadow-xs font-mono">
                <Ban className="w-2.5 h-2.5 text-rose-600" /> NO SUPPLY TODAY
              </span>
            )}
            {isArchived && (
              <span className="text-[10px] font-black bg-slate-800 text-amber-300 px-2 py-0.5 rounded-full flex items-center gap-1 shadow-xs font-mono">
                <Archive className="w-2.5 h-2.5" /> ARCHIVED
              </span>
            )}
            {!isArchived && !isNoSupply && isCheckedDone && (
              <span className="text-[10px] font-black bg-emerald-600 text-white px-2 py-0.5 rounded-full flex items-center gap-1 shadow-xs">
                <CheckCircle2 className="w-3 h-3 text-white" /> Bills Checked Done
              </span>
            )}
            {pendingCount > 0 && (
              <span className="text-[10px] font-black bg-amber-500 text-slate-950 px-2 py-0.5 rounded-full flex items-center gap-0.5 shadow-xs">
                ⚠️ {pendingCount} Pending
              </span>
            )}
            {onlineCount > 0 && (
              <span className="text-[10px] font-black bg-indigo-100 text-indigo-800 border border-indigo-300 px-2 py-0.5 rounded-full flex items-center gap-0.5">
                🌐 {onlineCount} Online
              </span>
            )}
            {missingBills > 0 && (
              <span className="text-[10px] font-black bg-rose-600 text-white px-2 py-0.5 rounded-full shadow-xs flex items-center gap-0.5 animate-pulse">
                <AlertTriangle className="w-3 h-3" />
                {missingBills} Bill{missingBills > 1 ? 's' : ''} Missing
              </span>
            )}
            {extraBills > 0 && (
              <span className="text-[10px] font-black bg-amber-500 text-slate-950 px-2 py-0.5 rounded-full shadow-xs flex items-center gap-0.5">
                +{extraBills} Extra Bill{extraBills > 1 ? 's' : ''}
              </span>
            )}
            {hasScams && (
              <span className="text-[10px] font-black bg-rose-600 text-white px-2 py-0.5 rounded-full shadow-xs animate-pulse flex items-center gap-1">
                <ShieldAlert className="w-3 h-3" /> {scamInfo.scamCount} SCAM BILL{scamInfo.scamCount > 1 ? 'S' : ''}
              </span>
            )}
          </div>

          {/* Delivery Counts / Empty State */}
          {hasBills ? (
            <div>
              <div className="flex items-center gap-2 flex-wrap text-[11px] font-medium text-slate-600">
                <span>Std: <b>{summary.domestic_14kg}</b></span>
                {loadSupplied > 0 && <span className="text-slate-700 font-bold">Load: {loadSupplied}</span>}
                {summary.composite_10kg > 0 && <span className="text-purple-700 font-bold">10kg: {summary.composite_10kg}</span>}
                <span className="text-emerald-700 font-bold">Cash: {summary.cash_count}</span>
                <span className="text-blue-700 font-bold">Online: {summary.upi_count}</span>
                {summary.due_count > 0 && <span className="text-rose-600 font-bold">Due: {summary.due_count}</span>}
              </div>
              {hasScams && (
                <div className="mt-1.5 flex items-center gap-1 text-[11px] font-bold text-rose-700 bg-rose-100/90 px-2 py-0.5 rounded-lg border border-rose-300 w-fit">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0 animate-bounce" />
                  <span>
                    🚨 {scamInfo.scamCount} duplicate bill already given by{' '}
                    <span className="font-black underline uppercase text-rose-950">
                      {scamInfo.duplicateWith.join(', ') || 'another agent'}
                    </span>!
                  </span>
                </div>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-slate-400">
              {isNoSupply ? 'Did not go for cylinder delivery today' : 'No bills recorded yet for this date'}
            </p>
          )}

          {/* ACTIONS TOOLBAR ROW (Comfortable touch targets for mobile) */}
          <div className="flex items-center gap-1.5 flex-wrap pt-1.5 border-t border-slate-200/60">
            {/* AI Check Button */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                // Open this boy's report without touching the scan selection.
                setBpclModalBoy(boy);
                setIsBpclModalOpen(true);
              }}
              className={`px-2.5 py-1 rounded-xl border transition-all active:scale-95 flex items-center gap-1 text-[11px] font-bold shadow-2xs ${
                isCheckedDone
                  ? 'bg-purple-100 hover:bg-purple-200 text-purple-800 border-purple-300'
                  : 'bg-purple-50 hover:bg-purple-100 text-purple-700 border-purple-200'
              }`}
              title="Add / Paste BPCL AI Status Report"
            >
              <Sparkles className="w-3.5 h-3.5 text-purple-600" />
              <span>AI Check</span>
            </button>

            {/* Downside Actions */}
            {isNoSupply ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleNoSupply(boy.name, boy.id, false);
                }}
                className="px-2.5 py-1 rounded-xl border border-rose-200 hover:border-emerald-500 bg-white hover:bg-emerald-50 text-rose-700 hover:text-emerald-800 text-[11px] font-bold transition-all shadow-2xs flex items-center gap-1 active:scale-95"
                title="Resume supply / Move back to active list"
              >
                <RotateCcw className="w-3.5 h-3.5 text-rose-600" />
                <span>Resume Supply</span>
              </button>
            ) : isArchived ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleToggleArchive(boy.name, boy.id, false);
                }}
                className="px-2.5 py-1 rounded-xl border border-slate-300 hover:border-emerald-500 bg-white hover:bg-emerald-50 text-slate-700 hover:text-emerald-800 text-[11px] font-bold transition-all shadow-2xs flex items-center gap-1 active:scale-95"
                title="Unarchive / Move back to active list"
              >
                <RotateCcw className="w-3.5 h-3.5 text-emerald-600" />
                <span>Unarchive</span>
              </button>
            ) : (
              <>
                {/* Mark Checked Toggle */}
                {!isCheckedDone ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleSetBoyCheckedDone(boy, true);
                    }}
                    className="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-white text-slate-700 hover:bg-emerald-50 hover:text-emerald-700 border border-slate-300 hover:border-emerald-400 transition-all shadow-2xs flex items-center gap-1 active:scale-95"
                    title="Click to mark bills checked done"
                  >
                    <span>⚪ Mark Checked</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleSetBoyCheckedDone(boy, false);
                    }}
                    className="px-2.5 py-1 rounded-xl text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-300 transition-all shadow-2xs flex items-center gap-1 active:scale-95"
                    title="Click to unmark checked done"
                  >
                    <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                    <span>Checked Done</span>
                  </button>
                )}

                {/* No Supply (Strictly only for delivery boys with 0 bills who did not go for supply) */}
                {!hasBills && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggleNoSupply(boy.name, boy.id, true);
                    }}
                    className="px-2.5 py-1 rounded-xl border border-slate-300 hover:border-rose-400 bg-white hover:bg-rose-50 text-slate-700 hover:text-rose-700 text-[11px] font-bold transition-all shadow-2xs flex items-center gap-1 active:scale-95"
                    title="Delivery boy did not go for supply today -> move to downside"
                  >
                    <Ban className="w-3.5 h-3.5 text-slate-500" />
                    <span>No Supply</span>
                  </button>
                )}

                {/* Archive */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleArchive(boy.name, boy.id, true);
                  }}
                  className="px-2.5 py-1 rounded-xl border border-slate-300 hover:border-amber-400 bg-white hover:bg-amber-50 text-slate-700 hover:text-amber-800 text-[11px] font-bold transition-all shadow-2xs flex items-center gap-1 active:scale-95"
                  title="Archive this delivery boy (move to downside)"
                >
                  <Archive className="w-3.5 h-3.5 text-slate-500" />
                  <span>Archive</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Big High-Visibility Alert for Pending Bills */}
        {pendingCount > 0 && (
          <div className="mt-1 p-2 sm:p-2.5 bg-gradient-to-r from-amber-500 via-amber-600 to-orange-500 text-slate-950 font-black text-xs rounded-xl flex items-center justify-between shadow-md shadow-amber-500/25 border border-amber-300 animate-pulse">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-base leading-none">🚨</span>
              <div className="min-w-0 text-left">
                <div className="text-[11px] font-black uppercase tracking-tight truncate">
                  {pendingCount} PENDING BILL{pendingCount > 1 ? 'S' : ''} DETECTED!
                </div>
                <div className="text-[9px] font-bold text-amber-950/85 -mt-0.5 truncate">
                  Action required: deliver or clear pending bills
                </div>
              </div>
            </div>
            <span className="bg-slate-950 text-amber-300 px-2.5 py-1 rounded-lg text-[10px] font-black uppercase shrink-0 flex items-center gap-1 shadow-sm">
              <span>View</span> &rarr;
            </span>
          </div>
        )}
      </div>
    );
  };

  const bpclModalTarget = bpclModalBoy || selectedBoy;
  const bpclModalTargetNorm = bpclModalTarget
    ? bpclModalTarget.name.trim().toUpperCase()
    : '';

  return (
    <div className="min-h-screen bg-slate-100 pb-56 pt-3 px-3 max-w-2xl mx-auto font-sans print:p-0 print:m-0 print:bg-white print:max-w-none print:pb-0 print:min-h-0">
      {/* Day End Page Main Content - Strictly Hidden on Print */}
      <div className="day-end-main-page print:hidden">
        {isDayLockedState && (
          <div className="sticky top-0 z-30 mb-3 rounded-2xl border border-amber-300 bg-amber-50 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 shadow-lg">
            <div className="flex items-center gap-2 text-[11px] sm:text-xs font-bold text-amber-900">
              <AlertTriangle size={15} className="text-amber-600 shrink-0" />
              <span>
                {reportDate} is locked.{' '}
                {isStaffOrManager
                  ? 'Staff/manager can unlock it to edit.'
                  : 'Ask staff or a manager to unlock it.'}
              </span>
            </div>
            {isStaffOrManager && (
              <button
                type="button"
                onClick={handleUnlockDay}
                className="bg-amber-500 hover:bg-amber-400 active:scale-95 text-slate-950 font-black text-[11px] px-3 py-1.5 rounded-xl transition-all"
              >
                Unlock {reportDate}
              </button>
            )}
          </div>
        )}
        {/* Top Header Card */}
        <div className="bg-gradient-to-br from-slate-900 via-indigo-950 to-blue-950 text-white rounded-3xl p-3.5 sm:p-4 shadow-xl border border-white/10 mb-3">
        {/* Header Title & Date Picker (Responsive for Mobile) */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between mb-3 gap-2.5">
          <div className="flex items-center justify-between w-full sm:w-auto gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <button
                onClick={handleBack}
                className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-white/10 hover:bg-white/20 active:scale-95 border border-white/20 flex items-center justify-center text-white transition-all shrink-0 shadow-sm"
                title="Go Back"
                aria-label="Go Back"
              >
                <ArrowLeft className="w-4 h-4 sm:w-5 sm:h-5 text-white" />
              </button>
              <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-amber-400/20 border border-amber-400/30 flex items-center justify-center text-amber-400 shrink-0">
                <ClipboardList className="w-4 h-4 sm:w-5 sm:h-5" />
              </div>
              <div className="min-w-0">
                <h1 className="text-sm sm:text-base font-black tracking-tight leading-tight truncate">Daily Cash Memos</h1>
                <p className="text-[10px] sm:text-[11px] text-blue-200 truncate">Centralized database for all delivery boys</p>
              </div>
            </div>

            {/* Mobile Date Picker */}
            <div className="sm:hidden shrink-0 flex items-center gap-1.5">
              <input
                type="date"
                value={reportDate}
                onChange={(e) => handleDateChange(e.target.value)}
                className="bg-white/10 border border-white/20 rounded-xl px-2 py-1 text-xs text-white focus:outline-none focus:ring-2 focus:ring-amber-400 font-bold"
              />
              <button
                type="button"
                onClick={() => setIsPendingClearOpen(true)}
                title="Select and clear pending bills for every delivery boy"
                className="bg-amber-400/90 hover:bg-amber-300 text-slate-950 px-2 py-1 rounded-xl text-[11px] font-black flex items-center gap-1 active:scale-95 transition-all"
              >
                <ListChecks className="w-3.5 h-3.5" />
                <span>Pending ({totalRosterPendingCount})</span>
              </button>
            </div>
          </div>

          {/* Desktop/Tablet Date Picker */}
          <div className="hidden sm:flex items-center gap-2 shrink-0">
            <input
              type="date"
              value={reportDate}
              onChange={(e) => handleDateChange(e.target.value)}
              className="bg-white/10 border border-white/20 rounded-xl px-2.5 py-1 text-xs text-white focus:outline-none focus:ring-2 focus:ring-amber-400 font-bold"
            />
            <button
              type="button"
              onClick={() => setIsPendingClearOpen(true)}
              title="Select and clear pending bills for every delivery boy"
              className="bg-amber-400/90 hover:bg-amber-300 text-slate-950 px-2.5 py-1 rounded-xl text-xs font-black flex items-center gap-1 active:scale-95 transition-all"
            >
              <ListChecks className="w-3.5 h-3.5" />
              <span>Clear Pending ({totalRosterPendingCount})</span>
            </button>
          </div>
        </div>

        {/* Tab Navigation: All Delivery Boys Overview vs Scan Bills */}
        <div className="grid grid-cols-2 gap-1.5 p-1 bg-black/30 rounded-2xl border border-white/10 mb-3">
          <button
            onClick={() => setActiveTab('ROSTER')}
            className={`min-h-[42px] py-1.5 px-2 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-1.5 ${
              activeTab === 'ROSTER'
                ? 'bg-amber-400 text-slate-950 shadow-md'
                : 'text-slate-300 hover:text-white hover:bg-white/5'
            }`}
          >
            <Users className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">
              <span className="sm:hidden">All Boys</span>
              <span className="hidden sm:inline">All Delivery Boys</span>
              {' '}({deliveryBoys.length})
            </span>
            {totalRosterScamsCount > 0 && (
              <span className="bg-rose-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded-full shadow-sm animate-pulse flex items-center gap-0.5 shrink-0">
                <ShieldAlert className="w-2.5 h-2.5" /> {totalRosterScamsCount}
              </span>
            )}
          </button>
          <button
            onClick={() => setActiveTab('SCAN')}
            className={`min-h-[42px] py-1.5 px-2 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-1.5 ${
              activeTab === 'SCAN'
                ? 'bg-amber-400 text-slate-950 shadow-md'
                : 'text-slate-300 hover:text-white hover:bg-white/5'
            }`}
          >
            <Camera className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{selectedBoy ? selectedBoy.name : 'Scan Bills'}</span>
            {entries.length > 0 && (
              <span className="bg-slate-950 text-amber-300 text-[10px] font-black px-1.5 py-0.2 rounded-full shrink-0">
                {entries.length}
              </span>
            )}
            {duplicateScamCount > 0 && (
              <span className="bg-rose-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded-full shadow-sm animate-pulse shrink-0">
                🚨 {duplicateScamCount}
              </span>
            )}
          </button>
        </div>

        {/* Delivery Boy Selector Banner (When in Scan mode or selecting) */}
        <div className="relative">
          <div className="bg-white/10 backdrop-blur-md rounded-2xl p-2.5 border border-white/15 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-amber-400/30 flex items-center justify-center text-amber-300 font-black text-xs shrink-0">
                {selectedBoyIndex ? `#${selectedBoyIndex}` : '?'}
              </div>
              <div className="min-w-0">
                <span className="text-[10px] text-blue-200 block">Active Delivery Boy</span>
                <span className="font-black text-white text-sm truncate block">
                  {selectedBoy ? selectedBoy.name : 'Select Delivery Boy'}
                </span>
              </div>
            </div>

            <button
              onClick={() => {
                // Closing the Switch Boy dropdown must clear its filter; it used
                // to stay applied invisibly and hide roster cards.
                if (isBoyDropdownOpen) setBoySearchQuery('');
                setIsBoyDropdownOpen(!isBoyDropdownOpen);
              }}
              className="bg-white/20 hover:bg-white/30 text-white font-bold px-3 py-1.5 rounded-xl text-xs flex items-center gap-1 transition-all active:scale-95 shrink-0"
            >
              Switch Boy <ChevronDown className={`w-3.5 h-3.5 transition-transform ${isBoyDropdownOpen ? 'rotate-180' : ''}`} />
            </button>
          </div>

          {/* Delivery Boy Selection Dropdown Modal */}
          {isBoyDropdownOpen && (
            <div className="absolute left-0 right-0 top-full mt-2 bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl z-50 p-2.5 max-h-72 overflow-y-auto">
              <div className="relative mb-2">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={boySearchQuery}
                  onChange={(e) => setBoySearchQuery(e.target.value)}
                  placeholder="Filter delivery boy name..."
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl pl-8 pr-2.5 py-1.5 text-xs text-white focus:outline-none focus:ring-1 focus:ring-amber-400"
                />
              </div>

              <div className="space-y-1">
                {filteredBoys.map((boy, idx) => {
                  const normName = boy.name.trim().toUpperCase();
                  const summary = rosterSummaries[normName];
                  const billCount = summary?.total_deliveries || 0;
                  const isSelected = selectedBoy?.name === boy.name;
                  const scamInfo = boyScamStats[normName];
                  const hasScams = scamInfo && scamInfo.scamCount > 0;

                  return (
                    <div
                      key={boy.id || boy.name}
                      onClick={() => handleSelectBoy(boy)}
                      className={`p-2 rounded-xl cursor-pointer flex items-center justify-between text-xs transition-colors ${
                        isSelected ? 'bg-amber-400 text-slate-950 font-bold' : 'hover:bg-slate-800 text-slate-200'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className={`min-w-[24px] h-6 px-1 rounded-md flex items-center justify-center font-black text-[10px] ${
                          hasScams ? 'bg-rose-600 text-white' : isSelected ? 'bg-slate-950 text-amber-300' : 'bg-white/15 text-amber-300'
                        }`}>
                          #{idx + 1}
                        </span>
                        <span className="font-bold">{boy.name}</span>
                        {archivedBoyNames.has(normName) && (
                          <span className="text-[9px] bg-slate-700 text-amber-300 font-mono font-bold px-1.5 py-0.5 rounded-full">
                            📦 ARCHIVED
                          </span>
                        )}
                        {noSupplyBoyNames.has(normName) && (
                          <span className="text-[9px] bg-rose-950 text-rose-300 border border-rose-800 font-mono font-bold px-1.5 py-0.5 rounded-full">
                            🚫 NO SUPPLY
                          </span>
                        )}
                        {hasScams && (
                          <span className="text-[9px] bg-rose-600 text-white font-black px-1.5 py-0.2 rounded-full animate-pulse">
                            🚨 {scamInfo.scamCount} SCAM
                          </span>
                        )}
                      </div>
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold ${
                        hasScams
                          ? 'bg-rose-600 text-white shadow-xs font-black'
                          : billCount > 0
                          ? (isSelected ? 'bg-slate-950 text-amber-300' : 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30')
                          : 'text-slate-500'
                      }`}>
                        {billCount > 0 ? `${billCount} bills` : '0 bills'}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ========================================================================= */}
      {/* TAB 1: ALL DELIVERY BOYS OVERVIEW (STAFF MASTER VIEW)                      */}
      {/* ========================================================================= */}
      {activeTab === 'ROSTER' && (
        <div className="space-y-3">
          <div className="bg-white rounded-3xl p-3.5 sm:p-4 shadow-sm border border-slate-200">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between mb-3 pb-2 border-b border-slate-100 gap-2">
              <div>
                <h2 className="text-xs font-black uppercase tracking-wider text-slate-800">
                  Delivery Boys Roster — {reportDate}
                </h2>
                <p className="text-[11px] text-slate-500">Every staff member sees live scanned bills here</p>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {totalRosterPendingCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsExportPendingModalOpen(true)}
                    className="bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 text-xs font-bold px-2.5 py-1 rounded-xl flex items-center gap-1 transition-all active:scale-95 shadow-2xs"
                    title="Print or Export All Delivery Pending Bills"
                  >
                    <Clock className="w-3.5 h-3.5 text-amber-600" />
                    <span>Pending Bills ({totalRosterPendingCount})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setIsExportOnlineModalOpen(true)}
                  className="bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-xs font-bold px-2.5 py-1 rounded-xl flex items-center gap-1 transition-all active:scale-95"
                  title="Print or Export All Online Bills"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Online Bills ({totalRosterOnlineCount})</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyAllBillsCsv()}
                  className="bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 text-xs font-bold px-2.5 py-1 rounded-xl flex items-center gap-1 transition-all active:scale-95 shadow-2xs"
                  title="Copy every delivery boy's bill numbers for this date as one comma-separated list"
                >
                  {copiedAllCsv ? (
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-emerald-600" />
                  )}
                  <span>{copiedAllCsv ? 'Copied!' : 'Copy All CSV'}</span>
                </button>
                <button
                  onClick={() => loadRosterData(reportDate)}
                  disabled={isLoadingRoster}
                  className="text-slate-600 hover:text-indigo-800 text-xs font-bold flex items-center gap-1 px-2 py-1 active:scale-95"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingRoster ? 'animate-spin' : ''}`} /> Refresh
                </button>
              </div>
            </div>

            {/* Export Xerox Banners: Pending Bills & Online Bills */}
            <div className={`grid gap-2 mb-3 ${totalRosterPendingCount > 0 ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}>
              {/* Export All Pending Bills Banner */}
              {totalRosterPendingCount > 0 && (
                <button
                  type="button"
                  onClick={() => setIsExportPendingModalOpen(true)}
                  className="bg-gradient-to-r from-amber-600 via-orange-600 to-amber-700 hover:from-amber-500 hover:to-orange-500 active:scale-[0.99] text-white p-3 rounded-2xl shadow-md shadow-amber-600/20 border-2 border-amber-300/40 flex items-center justify-between gap-2 transition-all text-left"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-slate-950 text-amber-300 flex items-center justify-center font-black shrink-0 shadow-md border border-amber-400/30">
                      <Clock className="w-4 h-4 sm:w-5 sm:h-5 text-amber-400 animate-pulse" />
                    </div>
                    <div className="min-w-0 text-left">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[9px] font-black uppercase bg-slate-950 text-amber-300 px-1.5 py-0.2 rounded font-mono">
                          XEROX PRINT
                        </span>
                        <h3 className="text-xs font-black uppercase text-white truncate">
                          Export Pending Bills
                        </h3>
                      </div>
                      <p className="text-[11px] text-amber-100 font-medium truncate mt-0.5">
                        Print pending sheet for all delivery boys ({deliveryBoys.length} boys)
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="bg-slate-950 text-amber-300 text-[11px] sm:text-xs font-black px-2 sm:px-2.5 py-1 rounded-xl shadow-sm whitespace-nowrap border border-amber-400/30">
                      {totalRosterPendingCount} <span className="hidden sm:inline">Pending Bills</span><span className="sm:hidden">Pending</span>
                    </span>
                    <span className="text-amber-200 text-sm">&rarr;</span>
                  </div>
                </button>
              )}

              {/* Export All Online Bills Big Xerox Banner */}
              <button
                type="button"
                onClick={() => setIsExportOnlineModalOpen(true)}
                className="bg-gradient-to-r from-indigo-700 via-blue-700 to-indigo-800 hover:from-indigo-600 hover:to-blue-600 active:scale-[0.99] text-white p-3 rounded-2xl shadow-md shadow-indigo-700/20 border-2 border-indigo-400/40 flex items-center justify-between gap-2 transition-all text-left"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-slate-950 text-indigo-300 flex items-center justify-center font-black shrink-0 shadow-md border border-indigo-400/30">
                    <Printer className="w-4 h-4 sm:w-5 sm:h-5 text-indigo-300 animate-pulse" />
                  </div>
                  <div className="min-w-0 text-left">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[9px] font-black uppercase bg-slate-950 text-amber-300 px-1.5 py-0.2 rounded font-mono">
                        XEROX PRINT
                      </span>
                      <h3 className="text-xs font-black uppercase text-white truncate">
                        Export All Online Bills
                      </h3>
                    </div>
                    <p className="text-[11px] text-indigo-100 font-medium truncate mt-0.5">
                      Print single submission sheet for all delivery boys ({deliveryBoys.length} boys)
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <span className="bg-amber-400 text-slate-950 text-[11px] sm:text-xs font-black px-2 sm:px-2.5 py-1 rounded-xl shadow-sm whitespace-nowrap">
                    {totalRosterOnlineCount} <span className="hidden sm:inline">Online Bills</span><span className="sm:hidden">Online</span>
                  </span>
                  <span className="text-indigo-200 text-sm">&rarr;</span>
                </div>
              </button>
            </div>

            {/* Total Scams Alert Banner in Roster */}
            {totalRosterScamsCount > 0 && (
              <div className="mb-3 p-3.5 rounded-2xl bg-gradient-to-r from-rose-600 via-rose-700 to-red-800 text-white flex items-center justify-between gap-3 shadow-lg shadow-rose-600/30 border-2 border-rose-300 animate-pulse">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-9 h-9 rounded-xl bg-white text-rose-600 flex items-center justify-center font-black shrink-0 shadow-md">
                    <ShieldAlert className="w-5 h-5 text-rose-600" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-black uppercase tracking-tight">
                      🚨 {totalRosterScamsCount} DOUBLE BILL SCAM{totalRosterScamsCount > 1 ? 'S' : ''} DETECTED IN ROSTER!
                    </p>
                    <p className="text-[11px] text-rose-100 font-medium truncate mt-0.5">
                      Identical cash memo numbers were submitted by multiple delivery boys today.
                    </p>
                  </div>
                </div>
                <span className="text-[10px] bg-white text-rose-700 font-black px-2.5 py-1 rounded-xl shrink-0 shadow-sm uppercase">
                  Audit Alert
                </span>
              </div>
            )}

            {isLoadingRoster ? (
              <div className="py-12 text-center text-slate-400">
                <Loader2 className="w-8 h-8 animate-spin mx-auto mb-2 text-indigo-600" />
                <p className="text-xs font-semibold">Loading daily delivery boy bills...</p>
              </div>
            ) : (
              <div className="space-y-6">
                {/* 1. ACTIVE DELIVERY BOYS SECTION (TOP) */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between px-1 mb-1.5 flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-black uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
                        <Users className="w-3.5 h-3.5 text-blue-600" />
                        Active Delivery Boys
                      </span>
                      <span className="text-[10px] font-black bg-blue-100 text-blue-800 border border-blue-200 px-2 py-0.5 rounded-full">
                        {activeBoys.length} Remaining
                      </span>
                    </div>
                    {totalDownsideCount > 0 && (
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {archivedBoys.length > 0 && (
                          <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-lg flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" /> {archivedBoys.length} Archived
                          </span>
                        )}
                        {noSupplyBoys.length > 0 && (
                          <span className="text-[11px] font-bold text-rose-700 bg-rose-50 border border-rose-200 px-2 py-0.5 rounded-lg flex items-center gap-1">
                            <Ban className="w-3 h-3 text-rose-600" /> {noSupplyBoys.length} No Supply
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {activeBoys.length === 0 ? (
                    <div className="py-8 px-4 text-center bg-gradient-to-br from-emerald-50 to-teal-50 border-2 border-dashed border-emerald-300 rounded-3xl">
                      <div className="w-12 h-12 rounded-2xl bg-emerald-600 text-white flex items-center justify-center mx-auto mb-2.5 shadow-md">
                        <CheckCircle2 className="w-6 h-6" />
                      </div>
                      <h3 className="text-sm font-black text-slate-900 uppercase">
                        All Delivery Boys Checked & Cleared! 🎉
                      </h3>
                      <p className="text-xs text-slate-600 font-medium mt-1 max-w-sm mx-auto">
                        Every delivery boy's bills have been verified or moved to downside ({archivedBoys.length} archived, {noSupplyBoys.length} no supply).
                      </p>
                    </div>
                  ) : (
                    activeBoys.map((boy, index) => renderDeliveryBoyCard(boy, index, false, false))
                  )}
                </div>

                {/* 2. DOWNSIDE LISTS — separate collapsibles so No Supply and
                    Checked & Archived open/close independently. */}
                {totalDownsideCount > 0 && (
                  <div className="pt-5 border-t-2 border-dashed border-slate-300 space-y-3">
                    {/* 2a. NO SUPPLY TODAY */}
                    {noSupplyBoys.length > 0 && (
                      <div className="space-y-2">
                        <button
                          type="button"
                          onClick={() => setIsNoSupplyCollapsed((v) => !v)}
                          className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-2xl bg-rose-50 border border-rose-200 hover:bg-rose-100/70 active:scale-[0.995] transition-all text-left"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-7 h-7 rounded-xl bg-rose-600 text-white flex items-center justify-center shrink-0 shadow-sm">
                              <Ban className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <h3 className="text-xs font-black uppercase tracking-wider text-rose-800">
                                  No Supply Today
                                </h3>
                                <span className="text-[10px] font-black bg-rose-200 text-rose-900 border border-rose-300 px-2 py-0.5 rounded-full">
                                  {noSupplyBoys.length}
                                </span>
                              </div>
                              <p className="text-[10px] text-rose-700/80 font-medium truncate">
                                Did not go for cylinder delivery
                              </p>
                            </div>
                          </div>
                          <span className="flex items-center gap-1 text-[11px] font-bold text-rose-700 bg-white/70 border border-rose-200 px-2 py-1 rounded-xl shrink-0">
                            {isNoSupplyCollapsed ? `Show (${noSupplyBoys.length})` : 'Collapse'}
                            <ChevronDown
                              className={`w-3.5 h-3.5 transition-transform ${isNoSupplyCollapsed ? '' : 'rotate-180'}`}
                            />
                          </span>
                        </button>

                        {!isNoSupplyCollapsed && (
                          <div className="space-y-2">
                            {noSupplyBoys.map((boy, index) =>
                              renderDeliveryBoyCard(boy, index, false, true)
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* 2b. CHECKED & ARCHIVED */}
                    {archivedBoys.length > 0 && (
                      <div className="space-y-2">
                        <button
                          type="button"
                          onClick={() => setIsArchivedCollapsed((v) => !v)}
                          className="w-full flex items-center justify-between gap-2 px-3 py-2.5 rounded-2xl bg-slate-100 border border-slate-300 hover:bg-slate-200/70 active:scale-[0.995] transition-all text-left"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="w-7 h-7 rounded-xl bg-slate-900 text-amber-300 flex items-center justify-center shrink-0 shadow-sm">
                              <Archive className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <h3 className="text-xs font-black uppercase tracking-wider text-slate-800">
                                  Checked & Archived
                                </h3>
                                <span className="text-[10px] font-black bg-emerald-100 text-emerald-800 border border-emerald-300 px-2 py-0.5 rounded-full">
                                  {archivedBoys.length}
                                </span>
                              </div>
                              <p className="text-[10px] text-slate-500 font-medium truncate">
                                Bills verification completed
                              </p>
                            </div>
                          </div>
                          <span className="flex items-center gap-1 text-[11px] font-bold text-slate-700 bg-white/80 border border-slate-200 px-2 py-1 rounded-xl shrink-0">
                            {isArchivedCollapsed ? `Show (${archivedBoys.length})` : 'Collapse'}
                            <ChevronDown
                              className={`w-3.5 h-3.5 transition-transform ${isArchivedCollapsed ? '' : 'rotate-180'}`}
                            />
                          </span>
                        </button>

                        {!isArchivedCollapsed && (
                          <div className="space-y-2">
                            {archivedBoys.map((boy, index) =>
                              renderDeliveryBoyCard(boy, index, true, false)
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: ACTIVE DELIVERY BOY BILL SCANNER & EDIT VIEW                         */}
      {/* ========================================================================= */}
      {activeTab === 'SCAN' && selectedBoy && (
        <div className="space-y-3">
          {/* Active Boy Status Banner (Responsive for Mobile) */}
          <div className="bg-white rounded-2xl p-3 border border-slate-200 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-8 h-8 rounded-xl bg-blue-100 text-blue-700 font-black flex items-center justify-center text-xs shrink-0">
                #{selectedBoyIndex || 1}
              </span>
              <div className="min-w-0">
                <h2 className="text-xs sm:text-sm font-black text-slate-900 leading-tight truncate">
                  {selectedBoy.name}'s Delivery Bills
                </h2>
                <p className="text-[10px] text-slate-500 flex items-center gap-1 truncate">
                  {lastSavedTime ? (
                    <>
                      <CheckCheck className="w-3 h-3 text-emerald-600 shrink-0" /> Last saved: {lastSavedTime}
                    </>
                  ) : (
                    'Not saved to database yet'
                  )}
                  {hasUnsavedChanges && (
                    <span className="text-amber-600 font-bold shrink-0">
                      • Unsaved Changes
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 w-full sm:w-auto">
              {isDayLockedState && isStaffOrManager && (
                <button
                  type="button"
                  onClick={handleUnlockDay}
                  className="flex-1 sm:flex-initial justify-center active:scale-95 font-black px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-1 shadow-xs transition-all border bg-amber-500 text-slate-950 border-amber-400"
                  title="Unlock this day to edit or delete bills"
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Unlock</span>
                </button>
              )}

              {!isCurrentBoyHasBills && (
                <button
                  type="button"
                  onClick={() => {
                    handleToggleNoSupply(selectedBoy.name, selectedBoy.id, !isCurrentBoyNoSupply);
                    if (!isCurrentBoyNoSupply) {
                      setActiveTab('ROSTER');
                    }
                  }}
                  className={`flex-1 sm:flex-initial justify-center active:scale-95 font-bold px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-1 shadow-xs transition-all border ${
                    isCurrentBoyNoSupply
                      ? 'bg-rose-50 text-rose-800 border-rose-300'
                      : 'bg-white hover:bg-rose-50 text-slate-700 hover:text-rose-800 border-slate-300'
                  }`}
                  title={isCurrentBoyNoSupply ? "Resume supply for this boy" : "Mark no supply & return to roster downside"}
                >
                  <Ban className="w-3.5 h-3.5 text-rose-500" />
                  <span>{isCurrentBoyNoSupply ? 'Resume Supply' : 'No Supply'}</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  handleToggleArchive(selectedBoy.name, selectedBoy.id, !isCurrentBoyArchived);
                  if (!isCurrentBoyArchived) {
                    setActiveTab('ROSTER');
                  }
                }}
                className={`flex-1 sm:flex-initial justify-center active:scale-95 font-bold px-2.5 py-1.5 rounded-xl text-xs flex items-center gap-1 shadow-xs transition-all border ${
                  isCurrentBoyArchived
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                    : 'bg-white hover:bg-amber-50 text-slate-700 hover:text-amber-800 border-slate-300'
                }`}
                title={isCurrentBoyArchived ? "Unarchive this delivery boy" : "Archive boy & return to roster downside"}
              >
                <Archive className="w-3.5 h-3.5 text-slate-500" />
                <span>{isCurrentBoyArchived ? 'Archived' : 'Archive'}</span>
              </button>

              <button
                onClick={handleSaveToDatabase}
                disabled={isSavingDb || (entries.length === 0 && !hasUnsavedChanges)}
                className={`flex-1 sm:flex-initial justify-center active:scale-95 font-black px-3.5 py-1.5 rounded-xl text-xs flex items-center gap-1.5 shadow-md transition-all shrink-0 ${
                  hasUnsavedChanges
                    ? 'bg-amber-400 hover:bg-amber-300 text-slate-950 ring-2 ring-amber-300 shadow-amber-500/30 animate-pulse'
                    : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/20 disabled:opacity-50'
                }`}
              >
                {isSavingDb ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                <span>{isSavingDb ? 'Saving...' : hasUnsavedChanges ? 'Save' : 'Saved'}</span>
              </button>
            </div>
          </div>

          {/* Gemini AI Receipt Scanner Launch Banner */}
          <button
            type="button"
            onClick={() => setIsLiveScannerOpen(true)}
            className="w-full bg-gradient-to-r from-amber-500 via-orange-500 to-amber-600 hover:from-amber-600 hover:to-orange-600 text-white font-bold p-3.5 rounded-3xl shadow-xl shadow-orange-500/25 active:scale-[0.99] transition-all flex items-center justify-between border-2 border-amber-300"
          >
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-slate-950 flex items-center justify-center text-amber-400 shrink-0 shadow-lg border border-amber-400/40">
                <Camera className="w-6 h-6 animate-pulse text-amber-400" />
              </div>
              <div className="text-left">
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-black uppercase bg-slate-950 text-amber-300 px-2 py-0.5 rounded-md font-mono">CAMERA AI</span>
                  <h3 className="text-sm font-black tracking-tight uppercase text-white">RECEIPT SCANNER</h3>
                </div>
                <p className="text-[11px] font-semibold text-amber-100 mt-0.5">Snap cash memos to auto-extract Cons No & Name</p>
              </div>
            </div>
            <span className="bg-slate-950 text-amber-300 border-2 border-amber-400 text-xs font-black px-3.5 py-2 rounded-2xl uppercase tracking-wider shrink-0 shadow-xl flex items-center gap-1.5">
              <Camera className="w-4 h-4 text-amber-400" />
              <span>SCAN BILLS</span>
            </span>
          </button>

          {/* Real-time KPI Metric Summary Strip */}
          <div className="bg-white rounded-2xl p-2.5 sm:p-3 shadow-sm border border-slate-200">
            <div className="grid grid-cols-4 gap-1.5 sm:gap-2 text-center">
              <div className="relative bg-blue-50/80 rounded-xl p-1.5 sm:p-2 border border-blue-100">
                <span className="text-[9px] sm:text-[10px] font-bold text-blue-600 block uppercase truncate">Total Bills</span>
                <span className="text-sm sm:text-base font-black text-blue-950">
                  {kpis.totalDeliveries}
                  {selectedBoyLoad > 0 ? `/${selectedBoyLoad}` : ''}
                </span>
                {selectedBoy && (
                  <button
                    type="button"
                    onClick={() => void handleEditSettlementLoad(selectedBoy)}
                    title="Edit total bills (morning load)"
                    className="absolute top-1 right-1 p-0.5 rounded-md text-blue-600 hover:bg-blue-200/70 active:scale-90 transition"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                )}
              </div>
              <div className="bg-purple-50/80 rounded-xl p-1.5 sm:p-2 border border-purple-100">
                <span className="text-[9px] sm:text-[10px] font-bold text-purple-600 block uppercase truncate">10kg Lite</span>
                <span className="text-sm sm:text-base font-black text-purple-950">{kpis.count10kg}</span>
              </div>
              <div className="bg-emerald-50/80 rounded-xl p-1.5 sm:p-2 border border-emerald-100">
                <span className="text-[9px] sm:text-[10px] font-bold text-emerald-600 block uppercase truncate">Cash</span>
                <span className="text-sm sm:text-base font-black text-emerald-950">{kpis.cashCount}</span>
              </div>
              <div className="bg-indigo-50/80 rounded-xl p-1.5 sm:p-2 border border-indigo-100">
                <span className="text-[9px] sm:text-[10px] font-bold text-indigo-600 block uppercase truncate">Online</span>
                <span className="text-sm sm:text-base font-black text-indigo-950">
                  {selectedOnlineStats.total > 0
                    ? `${selectedOnlineStats.delivered}/${selectedOnlineStats.total}`
                    : kpis.upiCount}
                </span>
              </div>
            </div>
          </div>

          {/* Load vs bills reconciliation: 45/46 bills, 11/11 online */}
          {selectedBoyLoad > 0 && (
            <div
              className={`rounded-2xl px-3 py-2 border flex flex-wrap items-center justify-between gap-2 ${
                kpis.totalDeliveries < selectedBoyLoad
                  ? 'bg-rose-50 border-rose-300'
                  : kpis.totalDeliveries > selectedBoyLoad
                  ? 'bg-amber-50 border-amber-300'
                  : 'bg-emerald-50 border-emerald-200'
              }`}
            >
              <div className="flex items-center gap-2 text-[11px] sm:text-xs font-black">
                {kpis.totalDeliveries < selectedBoyLoad ? (
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                ) : kpis.totalDeliveries > selectedBoyLoad ? (
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                )}
                <span
                  className={
                    kpis.totalDeliveries < selectedBoyLoad
                      ? 'text-rose-900'
                      : kpis.totalDeliveries > selectedBoyLoad
                      ? 'text-amber-900'
                      : 'text-emerald-900'
                  }
                >
                  Bills {kpis.totalDeliveries}/{selectedBoyLoad}
                  {selectedOnlineStats.total > 0 &&
                    ` • Online ${selectedOnlineStats.delivered}/${selectedOnlineStats.total}`}
                  {kpis.totalDeliveries < selectedBoyLoad
                    ? ` • ${selectedBoyLoad - kpis.totalDeliveries} bill${
                        selectedBoyLoad - kpis.totalDeliveries > 1 ? 's' : ''
                      } missing`
                    : kpis.totalDeliveries > selectedBoyLoad
                    ? ` • ${kpis.totalDeliveries - selectedBoyLoad} extra bill${
                        kpis.totalDeliveries - selectedBoyLoad > 1 ? 's' : ''
                      }`
                    : ' • Load fully billed'}
                </span>
              </div>
              {selectedOnlineStats.total > 0 && (
                <span
                  className={`text-[10px] font-black px-2 py-0.5 rounded-full border ${
                    selectedOnlineStats.delivered < selectedOnlineStats.total
                      ? 'bg-indigo-100 text-indigo-800 border-indigo-300'
                      : 'bg-emerald-100 text-emerald-800 border-emerald-300'
                  }`}
                >
                  🌐 {selectedOnlineStats.delivered}/{selectedOnlineStats.total} Online
                </span>
              )}
            </div>
          )}

          {/* Double-Bill Scam Alert Banner */}
          {duplicateScamCount > 0 && (
            <div className="bg-gradient-to-r from-rose-600 via-rose-700 to-red-800 text-white p-3.5 rounded-2xl shadow-xl shadow-rose-600/30 flex items-center justify-between gap-3 border-2 border-rose-300 animate-pulse">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-xl bg-white text-rose-600 flex items-center justify-center font-black shrink-0 shadow-md">
                  <ShieldAlert className="w-5 h-5 text-rose-600" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-xs font-black tracking-tight leading-tight uppercase flex items-center gap-1.5">
                    <span>🚨 {duplicateScamCount} Double Bill{duplicateScamCount > 1 ? 's' : ''} Detected (Last 7 Days)!</span>
                  </h3>
                  <p className="text-[11px] text-rose-100 font-medium truncate mt-0.5">
                    {duplicateScamCount === 1 ? 'This bill was' : 'These bills were'} already submitted in the last 7 days!
                  </p>
                </div>
              </div>
              <span className="text-[10px] font-black uppercase bg-white text-rose-700 px-2.5 py-1 rounded-xl shrink-0 shadow-sm">
                7-Day Guard
              </span>
            </div>
          )}

          {/* BPCL AI Verification: Pending & Online Bills Viewer */}
          <BpclBillsView
            key={`${reportDate}_${selectedBoy.id || selectedBoy.name}`}
            report={activeBpclReport}
            agentName={selectedBoy.name}
            reportDate={reportDate}
            scannedEntries={entries}
            loadCount={selectedBoyLoad}
            onOpenPasteModal={() => {
              setBpclModalBoy(selectedBoy);
              setIsBpclModalOpen(true);
            }}
            onToggleCheckedDone={handleToggleActiveCheckedDone}
            onAddBillToScanned={handleAddPendingBillToScanned}
            onOpenExportAllOnline={() => setIsExportOnlineModalOpen(true)}
            onOpenExportAllPending={() => setIsExportPendingModalOpen(true)}
            onConvertBillToOnline={handleConvertBillToOnline}
            onConvertAllOnlineConflicts={handleConvertAllOnlineConflicts}
            onReportUpdated={(newRep) => {
              const norm = (newRep.agent_name || '').trim().toUpperCase();
              setBpclReportsMap((prev) => ({ ...prev, [norm]: newRep }));
              // An async operation from the previous boy may finish after a
              // switch; never attach that report to the newly selected boy.
              if (
                selectedBoyRef.current?.name.trim().toUpperCase() === norm
              ) {
                setActiveBpclReport(newRep);
              }
            }}
          />

          {/* Quick Search & Bulk Paste Tabs */}
          <div className="bg-slate-200/80 p-1 rounded-2xl grid grid-cols-2 gap-1">
            <button
              onClick={() => setInputMode('single')}
              className={`py-2 px-1 rounded-xl text-[11px] font-bold transition-all flex items-center justify-center gap-1 ${
                inputMode === 'single' ? 'bg-white text-blue-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Search className="w-3.5 h-3.5" /> Search (33k+ Database)
            </button>
            <button
              onClick={() => setInputMode('bulk')}
              className={`py-2 px-1 rounded-xl text-[11px] font-bold transition-all flex items-center justify-center gap-1 ${
                inputMode === 'bulk' ? 'bg-white text-purple-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <FileText className="w-3.5 h-3.5" /> Bulk Paste Numbers
            </button>
          </div>

          {/* Input Section Card */}
          <div className="bg-white rounded-3xl p-3.5 shadow-sm border border-slate-200">
            {inputMode === 'single' ? (
              <div>
                <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl mb-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (searchField === 'consumer') return;
                      setSearchField('consumer');
                      setSingleInput('');
                      setSuggestions([]);
                      setShowSuggestions(false);
                      setSearchMessage('');
                    }}
                    className={`py-1.5 rounded-lg text-[11px] font-black transition-all ${
                      searchField === 'consumer'
                        ? 'bg-white text-blue-700 shadow-sm'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    Consumer No
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (searchField === 'mobile') return;
                      setSearchField('mobile');
                      setSingleInput('');
                      setSuggestions([]);
                      setShowSuggestions(false);
                      setSearchMessage('');
                    }}
                    className={`py-1.5 rounded-lg text-[11px] font-black transition-all ${
                      searchField === 'mobile'
                        ? 'bg-white text-blue-700 shadow-sm'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    Mobile No
                  </button>
                </div>
                <div className="relative" ref={searchContainerRef}>
                <form onSubmit={handleAddSingle} className="flex gap-2">
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="tel"
                      inputMode="tel"
                      enterKeyHint="search"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      value={singleInput}
                      onChange={(e) => setSingleInput(e.target.value)}
                      onFocus={() => {
                        if (suggestions.length > 0 || searchMessage) {
                          setShowSuggestions(true);
                        }
                      }}
                      placeholder={
                        searchField === 'consumer'
                          ? 'Consumer number...'
                          : 'Mobile number...'
                      }
                      className="w-full pl-9 pr-8 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:ring-2 focus:ring-blue-600 font-medium text-slate-800"
                    />
                    {singleInput && (
                      <button
                        type="button"
                        onClick={() => {
                          setSingleInput('');
                          setSuggestions([]);
                          setShowSuggestions(false);
                          setSearchMessage('');
                        }}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-1"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                    {isSearching && (
                      <Loader2 className="w-4 h-4 text-blue-600 animate-spin absolute right-8 top-1/2 -translate-y-1/2" />
                    )}
                  </div>
                  <button
                    type="submit"
                    className="bg-blue-600 text-white px-4 py-2.5 rounded-2xl text-sm font-bold hover:bg-blue-700 active:scale-95 transition-all flex items-center gap-1 shrink-0 shadow-md shadow-blue-600/20"
                  >
                    <Plus className="w-4 h-4" /> Add
                  </button>
                </form>

                {/* Suggestions Dropdown */}
                {showSuggestions && (suggestions.length > 0 || searchMessage) && (
                  <div className="absolute left-0 right-0 top-full mt-1.5 bg-white border border-blue-100 rounded-2xl shadow-2xl z-50 max-h-72 overflow-y-auto divide-y divide-slate-100 ring-1 ring-slate-900/5">
                    {suggestions.length > 0 ? (
                      <>
                        <div className="px-3 py-1.5 bg-slate-50 text-[11px] font-semibold text-slate-500 flex items-center justify-between sticky top-0 border-b border-slate-100">
                          <span>Matches ({suggestions.length})</span>
                          <span className="text-[10px] text-blue-600 font-semibold">Tap to add</span>
                        </div>
                        {suggestions.map((item) => (
                          <div
                            key={item.consumer_number}
                            onClick={() => handleSelectSuggestion(item)}
                            className="p-3 hover:bg-blue-50/80 cursor-pointer transition-colors flex items-center justify-between group"
                          >
                            <div className="min-w-0 pr-2">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-bold text-sm text-blue-900 font-mono">
                                  #{item.consumer_number}
                                </span>
                                <span className="font-semibold text-xs text-slate-800">
                                  {item.consumer_name}
                                </span>
                                {item.cylinder_type === '10KG_LITE' && (
                                  <span className="text-[9px] bg-purple-600 text-white font-bold px-1.5 py-0.5 rounded-md">
                                    10kg Lite
                                  </span>
                                )}
                              </div>
                              {item.address && (
                                <p className="text-[11px] text-slate-500 truncate max-w-xs flex items-center gap-1 mt-0.5">
                                  <MapPin className="w-3 h-3 text-slate-400 shrink-0" /> {item.address}
                                </p>
                              )}
                              {item.mobile && (
                                <p className="text-[10px] text-slate-500 font-mono mt-0.5">
                                  📱 {item.mobile}
                                </p>
                              )}
                            </div>
                            <ChevronRight className="w-4 h-4 text-slate-300 group-hover:text-blue-600 transition-colors shrink-0" />
                          </div>
                        ))}
                      </>
                    ) : (
                      <div className="px-3 py-3 text-[11px] text-slate-600">
                        <div className="flex items-center gap-1.5 font-bold text-amber-700">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          <span>No matching consumer found</span>
                        </div>
                        <p className="mt-1 leading-snug">{searchMessage}</p>
                        <p className="mt-1 text-[10px] text-slate-400">
                          {searchField === 'consumer'
                            ? 'You can still tap Add to look up the exact number.'
                            : 'Enter the 10-digit mobile number exactly.'}
                        </p>
                      </div>
                    )}
                  </div>
                )}
                </div>
              </div>
            ) : (
              <div>
                <label className="text-xs text-slate-600 font-medium block mb-1">
                  Paste Consumer Numbers (comma/space/newline separated):
                </label>
                <textarea
                  value={rawInput}
                  onChange={(e) => setRawInput(e.target.value)}
                  rows={3}
                  placeholder="Paste numbers e.g. 20365944, 20409893, 20486077..."
                  className="w-full p-2.5 text-xs bg-slate-50 border border-slate-200 rounded-2xl focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono text-slate-800"
                />
                <button
                  type="button"
                  onClick={handleProcessBulkInput}
                  disabled={isProcessing || !rawInput.trim()}
                  className="w-full mt-2 bg-indigo-600 text-white py-2.5 rounded-2xl text-xs font-bold hover:bg-indigo-700 disabled:opacity-50 active:scale-98 transition-all flex items-center justify-center gap-2 shadow-md shadow-indigo-600/20"
                >
                  {isProcessing ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" /> Verifying against 33k Database...
                    </>
                  ) : (
                    'Process Bulk Numbers'
                  )}
                </button>
              </div>
            )}
          </div>

          {/* Deliveries List */}
          <div className="bg-white rounded-3xl p-3.5 shadow-sm border border-slate-200">
            <div className="flex items-center justify-between mb-2.5 pb-2 border-b border-slate-100">
              <h2 className="text-xs font-bold text-slate-800 flex items-center gap-2 uppercase tracking-wider">
                <span>Completed Deliveries</span>
                <span className="bg-blue-100 text-blue-700 text-xs px-2 py-0.5 rounded-full font-black">
                  {entries.length}
                </span>
              </h2>
              {entries.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={handleCopyCsvNumbers}
                    className="text-[11px] text-indigo-600 hover:text-indigo-700 font-semibold flex items-center gap-1 hover:bg-indigo-50 px-2 py-1 rounded-lg transition-colors"
                  >
                    {copiedCsv ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                    {copiedCsv ? 'Copied CSV' : 'Copy CSV'}
                  </button>
                  <button
                    onClick={handleClearAllEntries}
                    className="text-[11px] text-rose-600 hover:text-rose-700 font-semibold flex items-center gap-1 hover:bg-rose-50 px-2 py-1 rounded-lg transition-colors"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Clear
                  </button>
                </div>
              )}
            </div>

            {/* In-List Search */}
            {entries.length > 0 && (
              <div className="relative mb-3">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={listSearchQuery}
                  onChange={(e) => setListSearchQuery(e.target.value)}
                  placeholder="Filter bills by number, name or address..."
                  className="w-full pl-8 pr-7 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-1 focus:ring-blue-600 text-slate-800"
                />
                {listSearchQuery && (
                  <button
                    onClick={() => setListSearchQuery('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}

            {entries.length === 0 ? (
              <div className="text-center py-8 text-slate-400">
                <ClipboardList className="w-9 h-9 mx-auto mb-1.5 opacity-40 text-slate-400" />
                <p className="text-xs font-bold text-slate-600">No bills added for {selectedBoy.name} yet</p>
                <p className="text-[11px] text-slate-400 mt-0.5">Use the Camera Scanner or Quick Search above</p>
              </div>
            ) : (
              <div className="space-y-2 pr-0.5">
                {displayedEntries.map((item, index) => {
                  const originalIndex = entries.findIndex(
                    (e) => numberKey(e.consumer_number) === numberKey(item.consumer_number)
                  );
                  // Only the live claim map counts. A stored duplicate flag can
                  // outlive the claim it points to (e.g. after the source bill
                  // was deleted), which kept showing a false scam alert.
                  const otherClaimant = crossAgentClaimedMap[numberKey(item.consumer_number)];

                  return (
                    <div
                      key={`${item.consumer_number}-${index}`}
                      className={`p-3 rounded-2xl border transition-colors ${
                        otherClaimant
                          ? 'border-2 border-rose-400 bg-rose-50/70 shadow-sm'
                          : 'border border-slate-100 bg-slate-50/90 hover:bg-slate-100'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <span className={`flex-shrink-0 w-6 h-6 rounded-full text-[11px] font-black flex items-center justify-center mt-0.5 ${
                            otherClaimant ? 'bg-rose-600 text-white' : 'bg-blue-600 text-white'
                          }`}>
                            {originalIndex + 1}
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-xs text-slate-900 font-mono">
                                #{item.consumer_number}
                              </span>
                              {otherClaimant ? (
                                <span className="inline-flex items-center gap-1 text-[9px] bg-rose-600 text-white font-black px-2 py-0.5 rounded-md shadow-xs animate-pulse">
                                  <ShieldAlert className="w-2.5 h-2.5" /> GIVEN BY {otherClaimant.agentName.toUpperCase()}
                                  {otherClaimant.date && (
                                    <span>
                                      ({(() => {
                                        const [y, m, d] = otherClaimant.date.split('-');
                                        return d && m && y ? `${d}-${m}-${y}` : otherClaimant.date;
                                      })()})
                                    </span>
                                  )}
                                </span>
                              ) : item.found ? (
                                <span className="inline-flex items-center gap-0.5 text-[9px] bg-emerald-100 text-emerald-700 font-bold px-1.5 py-0.5 rounded-md">
                                  <CheckCheck className="w-2.5 h-2.5" /> Verified
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-0.5 text-[9px] bg-amber-100 text-amber-700 font-bold px-1.5 py-0.5 rounded-md">
                                  <XCircle className="w-2.5 h-2.5" /> Unverified
                                </span>
                              )}
                              {item.source === 'camera' && (
                                <span className="inline-flex items-center gap-0.5 text-[9px] bg-orange-100 text-orange-700 font-bold px-1.5 py-0.5 rounded-md">
                                  <Camera className="w-2.5 h-2.5" /> AI Scan
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-800 font-bold truncate mt-0.5">{item.consumer_name}</p>
                            {item.address && (
                              <p className="text-[10px] text-slate-500 truncate max-w-xs">{item.address}</p>
                            )}

                            {/* Double-Bill Scam Warning Box */}
                            {otherClaimant && (
                              <div className="mt-2 p-2.5 rounded-xl bg-rose-100/90 border-2 border-rose-300 text-rose-950 flex items-start gap-2 text-xs shadow-xs">
                                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5 animate-bounce" />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center justify-between gap-1 flex-wrap">
                                    <p className="font-black text-rose-700 leading-tight">
                                      🚨 DOUBLE BILL ALERT (LAST 7 DAYS)
                                    </p>
                                    {otherClaimant.date && (
                                      <span className="text-[10px] bg-rose-200 text-rose-900 font-mono px-1.5 py-0.5 rounded-md font-black">
                                        {(() => {
                                          const [y, m, d] = otherClaimant.date.split('-');
                                          return d && m && y ? `${d}-${m}-${y}` : otherClaimant.date;
                                        })()}
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-[11px] font-semibold text-rose-900 mt-1 leading-snug">
                                    {otherClaimant.agentName.trim().toUpperCase() === selectedBoy?.name.trim().toUpperCase() ? (
                                      <>
                                        This bill was already submitted by{' '}
                                        <span className="font-black underline uppercase text-rose-950">
                                          {otherClaimant.agentName}
                                        </span>{' '}
                                        on{' '}
                                        <span className="font-black">
                                          {(() => {
                                            const [y, m, d] = (otherClaimant.date || reportDate).split('-');
                                            return d && m && y ? `${d}-${m}-${y}` : (otherClaimant.date || reportDate);
                                          })()}
                                        </span>
                                        ! The same delivery boy cannot submit the same bill twice within 7 days.
                                      </>
                                    ) : (
                                      <>
                                        This cash memo was already submitted by{' '}
                                        <span className="font-black underline uppercase text-rose-950">
                                          {otherClaimant.agentName}
                                        </span>{' '}
                                        on{' '}
                                        <span className="font-black">
                                          {(() => {
                                            const [y, m, d] = (otherClaimant.date || reportDate).split('-');
                                            return d && m && y ? `${d}-${m}-${y}` : (otherClaimant.date || reportDate);
                                          })()}
                                        </span>
                                        ! Another delivery boy cannot submit the same bill.
                                      </>
                                    )}
                                  </p>
                                </div>
                              </div>
                            )}

                            {/* Interactive Toggle Pills directly on the card */}
                            <div className="flex items-center gap-1.5 mt-2 flex-wrap">
                              {/* Cylinder Type Toggle */}
                              <button
                                type="button"
                                onClick={() => handleToggleCylinder(item.consumer_number)}
                                className={`text-[10px] font-bold px-2 py-0.5 rounded-lg border transition-all ${
                                  item.cylinder_type === '10KG_LITE'
                                    ? 'bg-purple-100 text-purple-700 border-purple-300'
                                    : item.cylinder_type === '19KG_COMM'
                                    ? 'bg-amber-100 text-amber-800 border-amber-300'
                                    : 'bg-slate-200 text-slate-700 border-slate-300'
                                }`}
                                title="Tap to change cylinder type"
                              >
                                {item.cylinder_type === '10KG_LITE' ? '10kg Lite' : item.cylinder_type === '19KG_COMM' ? '19kg Comm' : '14.2kg Std'}
                              </button>

                              {/* Payment Mode Toggle */}
                              <button
                                type="button"
                                onClick={() => handleTogglePayment(item.consumer_number)}
                                className={`text-[10px] font-bold px-2 py-0.5 rounded-lg border transition-all ${
                                  item.payment_mode === 'CASH'
                                    ? 'bg-emerald-100 text-emerald-700 border-emerald-300'
                                    : item.payment_mode === 'UPI'
                                    ? 'bg-blue-100 text-blue-700 border-blue-300'
                                    : 'bg-rose-100 text-rose-700 border-rose-300'
                                }`}
                                title="Tap to change payment mode (Cash / Online / Due)"
                              >
                                {item.payment_mode === 'UPI' ? 'Online' : item.payment_mode === 'CASH' ? 'Cash' : item.payment_mode === 'DUE' ? 'Due' : item.payment_mode}
                              </button>

                              {/* Empty Cylinder Toggle */}
                              <button
                                type="button"
                                onClick={() => handleToggleEmpty(item.consumer_number)}
                                className={`text-[10px] font-bold px-2 py-0.5 rounded-lg border transition-all ${
                                  item.empty_collected
                                    ? 'bg-teal-100 text-teal-800 border-teal-300'
                                    : 'bg-slate-100 text-slate-400 border-slate-200 line-through'
                                }`}
                                title="Tap to toggle empty collected"
                              >
                                {item.empty_collected ? 'Empty: Yes' : 'Empty: No'}
                              </button>
                            </div>
                          </div>
                        </div>

                        {/* Delete Button */}
                        <button
                          onClick={() => handleRemoveEntry(item.consumer_number)}
                          className="w-7 h-7 flex items-center justify-center text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-xl transition-colors shrink-0"
                          title="Remove"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* FLOATING ACTION DOCK: DIRECT DATABASE SAVE (PRIMARY)                       */}
      {/* ========================================================================= */}
      {activeTab === 'SCAN' && selectedBoy && (
        isFloatingDockMinimized ? (
          <button
            type="button"
            onClick={() => setIsFloatingDockMinimized(false)}
            className={`fixed bottom-[74px] right-3 z-40 px-3.5 py-2 rounded-2xl shadow-2xl flex items-center gap-2 font-black text-xs backdrop-blur-md border transition-all active:scale-95 ${
              hasUnsavedChanges
                ? 'bg-amber-400 text-slate-950 border-amber-300 ring-2 ring-amber-300 animate-pulse shadow-amber-500/30'
                : 'bg-slate-900/95 text-emerald-400 border-slate-700 shadow-slate-950/40'
            }`}
            title="Expand Save Dock"
          >
            {hasUnsavedChanges ? (
              <>
                <Save className="w-3.5 h-3.5 text-slate-950" />
                <span>Save ({entries.length})</span>
              </>
            ) : (
              <>
                <CheckCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>{entries.length} Saved</span>
              </>
            )}
            <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
          </button>
        ) : (
          <div className="fixed bottom-[68px] left-3 right-3 z-40 max-w-2xl mx-auto animate-in fade-in slide-in-from-bottom-2 duration-150">
            <div className="bg-slate-900/95 backdrop-blur-md border border-slate-700/80 p-2 sm:p-2.5 rounded-2xl shadow-2xl flex gap-1.5 sm:gap-2 items-center">
              {/* Primary Action: Save to Database */}
              <button
                onClick={handleSaveToDatabase}
                disabled={isSavingDb || (entries.length === 0 && !hasUnsavedChanges)}
                className={`flex-1 active:scale-98 text-white py-2.5 sm:py-3 px-2.5 sm:px-4 rounded-xl font-black text-xs sm:text-sm disabled:opacity-50 transition-all flex items-center justify-center gap-1.5 sm:gap-2 shadow-lg min-w-0 ${
                  hasUnsavedChanges
                    ? 'bg-amber-400 hover:bg-amber-300 text-slate-950 shadow-amber-500/30 animate-pulse'
                    : 'bg-emerald-700/90 hover:bg-emerald-600 text-white shadow-emerald-700/20'
                }`}
              >
                {isSavingDb ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    <span className="hidden sm:inline">Saving to Database...</span>
                    <span className="sm:hidden">Saving...</span>
                  </>
                ) : hasUnsavedChanges ? (
                  <>
                    <Save className="w-4 h-4 shrink-0" />
                    <span className="hidden sm:inline">Save Changes ({entries.length} Bills)</span>
                    <span className="sm:hidden">Save ({entries.length} Bills)</span>
                  </>
                ) : (
                  <>
                    <CheckCheck className="w-4 h-4 text-emerald-300 shrink-0" />
                    <span className="hidden sm:inline">Saved ({entries.length} Bills in Database)</span>
                    <span className="sm:hidden">{entries.length} Saved in DB</span>
                  </>
                )}
              </button>

              {/* Quick Camera Scanner Button in Floating Dock */}
              <button
                type="button"
                onClick={() => setIsLiveScannerOpen(true)}
                className="bg-gradient-to-r from-amber-400 to-amber-500 hover:from-amber-300 hover:to-amber-400 active:scale-95 text-slate-950 p-2.5 sm:p-3 rounded-xl transition-all flex items-center justify-center shrink-0 font-black shadow-md shadow-amber-400/30"
                title="Open Gemini AI Camera Scanner"
              >
                <Camera className="w-4 h-4 text-slate-950" />
              </button>

              {/* Secondary Option: WhatsApp Share (Optional) */}
              <button
                onClick={handleShareWhatsApp}
                disabled={entries.length === 0}
                className="bg-white/10 hover:bg-white/20 active:scale-98 text-white p-2.5 sm:p-3 rounded-xl disabled:opacity-40 transition-all flex items-center justify-center shrink-0 border border-white/10"
                title="Share WhatsApp copy (Optional)"
              >
                <Send className="w-4 h-4 text-emerald-400" />
              </button>

              {/* Secondary Option: Copy CSV */}
              <button
                onClick={handleCopyCsvNumbers}
                disabled={entries.length === 0}
                className="bg-white/10 hover:bg-white/20 active:scale-98 text-white p-2.5 sm:p-3 rounded-xl disabled:opacity-40 transition-all flex items-center justify-center shrink-0 border border-white/10"
                title="Copy CSV Numbers"
              >
                {copiedCsv ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4 text-slate-300" />}
              </button>

              {/* Minimize Dock Button */}
              <button
                type="button"
                onClick={() => setIsFloatingDockMinimized(true)}
                className="bg-white/5 hover:bg-white/15 text-slate-400 hover:text-white p-2 sm:p-2.5 rounded-xl transition-all flex items-center justify-center shrink-0 border border-white/5"
                title="Minimize save dock to view bills"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )
      )}
      </div>

      {/* Live Camera Scanner Modal */}
      <div className="print:hidden">
        <LiveCameraScannerModal
          isOpen={isLiveScannerOpen}
          onClose={() => setIsLiveScannerOpen(false)}
          onConsumerScanned={handleConsumerAutoScanned}
          existingNumbers={entries.map((e) => e.consumer_number)}
          claimedByOtherAgents={crossAgentClaimedMap}
          agentName={selectedBoy?.name}
          agentId={selectedBoy?.id}
        />
      </div>

      {/* BPCL AI Status Report Paste & Parse Modal */}
      {isBpclModalOpen && (
        <div className="print:hidden">
          <BpclReportModal
            isOpen={isBpclModalOpen}
            onClose={() => {
              setIsBpclModalOpen(false);
              setBpclModalBoy(null);
            }}
            agentName={bpclModalTarget ? bpclModalTarget.name : 'Delivery Boy'}
            agentId={bpclModalTarget?.id}
            reportDate={reportDate}
            existingReport={
              bpclModalTargetNorm ? bpclReportsMap[bpclModalTargetNorm] || null : null
            }
            onSaved={(newRep) => {
              const norm = (newRep.agent_name || '').trim().toUpperCase();
              setBpclReportsMap((prev) => ({ ...prev, [norm]: newRep }));
              // Only replace the scan view's report when it is the same boy.
              if (
                norm &&
                selectedBoyRef.current?.name.trim().toUpperCase() === norm
              ) {
                setActiveBpclReport(newRep);
              }
            }}
          />
        </div>
      )}

      {/* Export All Online Bills Sheet Modal */}
      {isExportOnlineModalOpen && (
        <ExportOnlineBillsModal
          isOpen={isExportOnlineModalOpen}
          onClose={() => setIsExportOnlineModalOpen(false)}
          reportDate={reportDate}
          deliveryBoys={deliveryBoys}
          bpclReportsMap={bpclReportsMap}
        />
      )}

      {/* Clear pending bills for all delivery boys (select, then clear) */}
      {isPendingClearOpen && (
        <PendingClearAllModal
          isOpen={isPendingClearOpen}
          onClose={() => setIsPendingClearOpen(false)}
          reportDate={reportDate}
          bpclReportsMap={bpclReportsMap}
          rosterSummaries={rosterSummaries}
          onReportUpdated={(norm, report) => {
            setBpclReportsMap((prev) => ({ ...prev, [norm]: report }));
            // The scan view behind this modal must also stop showing bills that
            // were just cleared; otherwise its pending list stays stale until a
            // manual refresh.
            if (selectedBoyRef.current?.name.trim().toUpperCase() === norm) {
              setActiveBpclReport(report);
            }
          }}
        />
      )}

      {/* Export All Pending Bills Sheet Modal */}
      {isExportPendingModalOpen && (
        <ExportPendingBillsModal
          isOpen={isExportPendingModalOpen}
          onClose={() => setIsExportPendingModalOpen(false)}
          reportDate={reportDate}
          deliveryBoys={deliveryBoys}
          bpclReportsMap={bpclReportsMap}
        />
      )}

      <div className="print:hidden">
        <AgentBottomNav />
      </div>
    </div>
  );
};

export default StaffDayEndSummary;
