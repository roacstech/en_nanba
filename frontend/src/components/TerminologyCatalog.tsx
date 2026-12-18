'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  Search,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Check,
  RefreshCw,
  Database,
  ExternalLink,
  AlertTriangle,
  FileText,
  X,
  ShieldAlert,
  Pill,
  Sparkles,
  Building2,
  CheckCircle2,
  HeartPulse,
  Info,
} from 'lucide-react';
import { api, API_BASE, TerminologyEntry, TerminologyCatalogResponse, CompleteMedicineDetails } from '../lib/api';

const TERMINOLOGY_METADATA: Record<string, {
  badge: string;
  queryParam: string;
  browserUrl: string;
  browserLabel: string;
  docsUrl: string;
  docsLabel: string;
}> = {
  ucum: {
    badge: 'Unified Code for Units of Measure',
    queryParam: 'mg',
    browserUrl: 'https://ucum.org',
    browserLabel: 'UCUM Specification Portal',
    docsUrl: 'https://ucum.org/trac',
    docsLabel: 'UCUM Official Documentation',
  },
  atc: {
    badge: 'WHO ATC, US DailyMed & openFDA Official SPL Registry',
    queryParam: 'metformin',
    browserUrl: 'https://dailymed.nlm.nih.gov/dailymed/',
    browserLabel: 'NLM DailyMed Official Drug Label Repository',
    docsUrl: 'https://dailymed.nlm.nih.gov/dailymed/app-support-web-services.cfm',
    docsLabel: 'DailyMed Web Services & SPL Documentation',
  },
  dicom: {
    badge: 'NEMA DICOM Standard',
    queryParam: 'ct',
    browserUrl: 'https://www.dicomstandard.org',
    browserLabel: 'DICOM Standard Portal',
    docsUrl: 'https://www.dicomstandard.org/current',
    docsLabel: 'DICOM Technical Specifications',
  },
  fhir: {
    badge: 'HL7 FHIR Release 5',
    queryParam: 'observation',
    browserUrl: 'https://hl7.org/fhir/',
    browserLabel: 'HL7 FHIR Official Specification',
    docsUrl: 'https://hl7.org/fhir/resourcelist.html',
    docsLabel: 'FHIR Resource Index',
  },
  procedures: {
    badge: 'WHO ICHI & SNOMED CT Procedures',
    queryParam: 'biopsy',
    browserUrl: 'https://www.who.int/standards/classifications/international-classification-of-health-interventions',
    browserLabel: 'WHO ICHI Platform',
    docsUrl: 'https://browser.ihtsdotools.org',
    docsLabel: 'SNOMED CT Procedure Browser',
  },
};

interface TerminologyCatalogProps {
  terminologyId: string; // e.g. 'snomed', 'loinc'
  title: string;         // e.g. 'SNOMED CT Official Catalog'
}

export const TerminologyCatalog: React.FC<TerminologyCatalogProps> = ({ terminologyId, title }) => {
  const [entries, setEntries] = useState<TerminologyEntry[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [page, setPage] = useState<number>(1);
  const [limit, setLimit] = useState<number>(50);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedQuery, setDebouncedQuery] = useState<string>('');
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Inline expansion state for long descriptions and adverse reactions
  const [expandedDesc, setExpandedDesc] = useState<Record<string, boolean>>({});
  const [expandedSideEffects, setExpandedSideEffects] = useState<Record<string, boolean>>({});

  // Full DailyMed FDA Prescribing Information Modal State
  const [selectedMedicine, setSelectedMedicine] = useState<TerminologyEntry | null>(null);
  const [medicineDetails, setMedicineDetails] = useState<CompleteMedicineDetails | null>(null);
  const [loadingDetails, setLoadingDetails] = useState<boolean>(false);
  const [selectedLabelSetId, setSelectedLabelSetId] = useState<string>('');
  const [activeTab, setActiveTab] = useState<
    | 'indications'
    | 'adverse'
    | 'dosage'
    | 'warnings'
    | 'contra'
    | 'interactions'
    | 'pharmacology'
    | 'populations'
    | 'overdose'
    | 'elements'
  >('indications');

  // Debounce search input to avoid spamming while typing
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedQuery(searchQuery);
      setPage(1); // Reset to page 1 on new search
    }, 250);
    return () => clearTimeout(handler);
  }, [searchQuery]);

  // Fetch catalog data from backend API
  const fetchCatalog = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res: TerminologyCatalogResponse = await api.getTerminologyCatalog(terminologyId, {
        page,
        limit,
        q: debouncedQuery.trim() || undefined,
      });

      setEntries(res.data || []);
      setTotal(res.total || 0);
      const nextTotalPages = res.totalPages || 1;
      setTotalPages(nextTotalPages);
      if (res.page && res.page !== page) {
        setPage(res.page);
      } else if (page > nextTotalPages) {
        setPage(nextTotalPages);
      }
    } catch (err: any) {
      console.error(`Failed to load ${terminologyId} catalog`, err);
      setError(err.message || `Failed to fetch ${terminologyId} data`);
    } finally {
      setIsLoading(false);
    }
  }, [terminologyId, page, limit, debouncedQuery]);

  useEffect(() => {
    fetchCatalog();
  }, [fetchCatalog]);

  // Fetch detailed DailyMed prescribing information when a medicine is selected
  useEffect(() => {
    if (!selectedMedicine) {
      setMedicineDetails(null);
      return;
    }

    let isCancelled = false;
    setLoadingDetails(true);

    api
      .getMedicineDetails({
        rxcui: selectedMedicine.rxNormCui,
        name: selectedMedicine.display,
        setId: selectedLabelSetId || selectedMedicine.setId,
      })
      .then(res => {
        if (!isCancelled && res.success) {
          setMedicineDetails(res.data);
          if (!selectedLabelSetId && res.data.set_id) {
            setSelectedLabelSetId(res.data.set_id);
          }
        }
      })
      .catch(err => {
        console.error('Failed to load full medicine details', err);
      })
      .finally(() => {
        if (!isCancelled) setLoadingDetails(false);
      });

    return () => {
      isCancelled = true;
    };
  }, [selectedMedicine, selectedLabelSetId]);

  // Copy code handler
  const handleCopyCode = (code: string) => {
    navigator.clipboard.writeText(code);
    setCopiedCode(code);
    setTimeout(() => setCopiedCode(null), 2000);
  };

  const isMedicine = terminologyId.toLowerCase() === 'atc';

  return (
    <div className="w-full flex flex-col gap-2 animate-fadeIn">
      {/* 1. Header Section */}
      {(() => {
        const meta = TERMINOLOGY_METADATA[terminologyId] || null;
        return (
          <div className="bg-white dark:bg-slate-900 rounded-md p-6 border border-slate-200 dark:border-slate-800 shadow-sm space-y-4">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
                <div className="flex flex-wrap items-center gap-3">
                  <h1 className="text-2xl font-black tracking-tight text-slate-900 dark:text-white">
                    {title}
                  </h1>
                  {meta?.badge && (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-indigo-100 text-indigo-800 dark:bg-indigo-950/80 dark:text-indigo-300 border border-indigo-300 dark:border-indigo-800 shadow-xs">
                      <span className="w-2 h-2 rounded-full bg-indigo-500 animate-pulse" />
                      {meta.badge}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 text-xs font-medium text-slate-500 dark:text-slate-400">
                  <span>Database Size:</span>
                  <span className="font-bold text-slate-900 dark:text-white">
                    {total.toLocaleString()} Entries
                  </span>
                </div>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Browse, search, and verify standard clinical codes, complete FDA package inserts, and drug specifications.
              </p>

              {/* Line-by-line Official API & Resource Links */}
              <div className="mt-3 flex flex-col gap-1.5 text-xs">
                {/* Live Search API Endpoint */}
                <div className="flex items-center gap-2">
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
                  <span className="font-semibold text-slate-700 dark:text-slate-300">Live Search API:</span>
                  <code className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-blue-600 dark:text-blue-400 font-mono text-[11px] select-all">
                    {API_BASE}/normalize/terminologies/{terminologyId}?q={meta?.queryParam || 'sample'}
                  </code>
                  <a
                    href={`${API_BASE}/normalize/terminologies/${terminologyId}?q=${meta?.queryParam || 'sample'}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 hover:underline text-[10px] font-bold"
                  >
                    <span>Live JSON</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>

                {/* Official Web Platform / Browser */}
                {meta?.browserUrl && (
                  <div className="flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                    <span className="font-semibold text-slate-700 dark:text-slate-300">{meta.browserLabel}:</span>
                    <a
                      href={meta.browserUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors font-mono text-[11px] truncate max-w-md"
                    >
                      <span className="truncate">{meta.browserUrl}</span>
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                  </div>
                )}

                {/* Technical Docs / Specifications */}
                {meta?.docsUrl && (
                  <div className="flex items-center gap-2">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                    <span className="font-semibold text-slate-700 dark:text-slate-300">{meta.docsLabel}:</span>
                    <a
                      href={meta.docsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-slate-500 dark:text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 transition-colors font-mono text-[11px] truncate max-w-md"
                    >
                      <span className="truncate">{meta.docsUrl}</span>
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* 2. Search & Controls Bar */}
      <div className="bg-white dark:bg-slate-900 rounded-md p-4 border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col sm:flex-row items-center justify-between gap-3">
        <div className="relative w-full sm:max-w-md">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input
            type="text"
            placeholder={`Search ${terminologyId.toUpperCase()} by code, name, category, or clinical text...`}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 text-xs font-semibold"
            >
              Clear
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 self-end sm:self-auto">
          <div className="flex items-center gap-1.5 text-xs text-slate-500">
            <span>Rows:</span>
            <select
              value={limit}
              onChange={(e) => {
                setLimit(Number(e.target.value));
                setPage(1);
              }}
              className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg px-2 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            >
              <option value={20}>20 / page</option>
              <option value={50}>50 / page</option>
              <option value={100}>100 / page</option>
            </select>
          </div>

          <button
            onClick={() => fetchCatalog()}
            disabled={isLoading}
            className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors disabled:opacity-50"
            title="Refresh Catalog"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 3. Catalog Table */}
      <div className="bg-white dark:bg-slate-900 rounded-md border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden">
        {/* Table Title Banner */}
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-black uppercase tracking-wider text-slate-900 dark:text-white">
              {terminologyId.toUpperCase()} Records
            </h2>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300 border border-blue-200/60 dark:border-blue-900/40">
              {total.toLocaleString()} found
            </span>
          </div>

          <div className="text-xs text-slate-400">
            Showing {entries.length} entries on page {page}
          </div>
        </div>

        {/* Loading / Error States */}
        {isLoading ? (
          <div className="p-12 flex flex-col items-center justify-center gap-3 text-slate-400">
            <RefreshCw className="w-6 h-6 animate-spin text-blue-500" />
            <p className="text-xs font-medium animate-pulse">Loading {terminologyId.toUpperCase()} catalog entries...</p>
          </div>
        ) : error ? (
          <div className="p-12 text-center text-rose-500 text-xs">
            <p className="font-semibold mb-2">Error loading terminology:</p>
            <p className="font-mono bg-rose-50 dark:bg-rose-950/30 p-2 rounded max-w-md mx-auto">{error}</p>
          </div>
        ) : entries.length === 0 ? (
          <div className="p-12 text-center text-slate-400 text-xs">
            No entries found matching your query &quot;{debouncedQuery}&quot;.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50 text-[10px] font-black uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 px-4 w-32">Code</th>
                  <th className="py-2.5 px-4 w-64">Display Term</th>
                  {isMedicine ? (
                    <th className="py-2.5 px-4 w-48">Dosage & Form</th>
                  ) : (
                    <th className="py-2.5 px-4 w-48">Category</th>
                  )}
                  <th className="py-2.5 px-4 hidden sm:table-cell">Description / Clinical Indication</th>
                  {isMedicine && (
                    <th className="py-2.5 px-4 hidden sm:table-cell w-96">Reported Adverse Reactions</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 text-xs">
                {entries.map((entry, idx) => {
                  const qtyString = entry.quantity;
                  const doseAmount = entry.doseAmount;
                  const measurementUnit = entry.measurementUnit;
                  const dosageForm = entry.dosageForm;
                  const route = entry.route;

                  return (
                    <tr
                      key={`${entry.code}-${idx}`}
                      className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors group"
                    >
                      {/* Code Column with Copy */}
                      <td className="py-2.5 px-4 font-mono font-bold text-slate-700 dark:text-slate-300 align-top">
                        <div className="flex items-center gap-1.5">
                          <span className="text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/40 px-1.5 py-0.5 rounded text-[11px] border border-blue-200/60 dark:border-blue-900/40">
                            {entry.code}
                          </span>
                          <button
                            onClick={() => handleCopyCode(entry.code)}
                            className="p-1 rounded text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors opacity-0 group-hover:opacity-100"
                            title="Copy Code"
                          >
                            {copiedCode === entry.code ? (
                              <Check className="w-3 h-3 text-emerald-500" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                        </div>
                      </td>

                      {/* Display Term */}
                      <td className="py-2.5 px-4 align-top">
                        <div className="font-semibold text-slate-900 dark:text-white leading-snug">
                          {entry.display}
                        </div>
                        {entry.rxNormCui && (
                          <div className="flex items-center gap-1.5 mt-1">
                            <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-mono font-medium bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200/60 dark:border-emerald-800/50">
                              RxCUI: {entry.rxNormCui}
                            </span>
                            {isMedicine && (
                              <button
                                onClick={() => {
                                  setSelectedMedicine(entry);
                                  setSelectedLabelSetId(entry.setId || '');
                                }}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition-colors border border-indigo-200/60 dark:border-indigo-800/40 cursor-pointer"
                                title="View Complete FDA Prescribing Information"
                              >
                                <FileText className="w-3 h-3" />
                                <span>FDA SPL Insert</span>
                              </button>
                            )}
                          </div>
                        )}
                        <span className="text-[10px] text-slate-400 uppercase tracking-wider font-mono mt-1 inline-block">
                          {entry.system}
                        </span>
                      </td>

                      {/* Dedicated Dosage Quantity & Measurement column for Medicines */}
                      {isMedicine && (
                        <td className="py-2.5 px-4 align-top">
                          <div className="flex flex-col gap-1.5">
                            {/* Quantity and Measurement Unit Badges */}
                            <div className="flex flex-wrap items-center gap-1.5">
                              {doseAmount ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-300 border border-blue-200/80 dark:border-blue-800/60" title="Dosage Strength / Amount">
                                  <span className="text-blue-500 dark:text-blue-400 font-semibold mr-1">Qty:</span>
                                  {doseAmount}
                                </span>
                              ) : null}
                              {measurementUnit ? (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border border-emerald-200/80 dark:border-emerald-800/60" title="Measurement Unit">
                                  <span className="text-emerald-600 dark:text-emerald-400 font-semibold mr-1">Unit:</span>
                                  {measurementUnit}
                                </span>
                              ) : null}
                              {!doseAmount && !measurementUnit && qtyString && (
                                <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                  <span className="text-slate-500 mr-1">Dose:</span>
                                  {qtyString}
                                </span>
                              )}
                            </div>

                            {/* Dosage Form & Administration Route */}
                            <div className="flex flex-wrap items-center gap-1">
                              {dosageForm && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                                  {dosageForm}
                                </span>
                              )}
                              {route && (
                                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300 border border-purple-200/70 dark:border-purple-800/50">
                                  Route: {route}
                                </span>
                              )}
                            </div>
                          </div>
                        </td>
                      )}

                      {!isMedicine && (
                        <td className="py-2.5 px-4 align-top">
                          {entry.category ? (
                            <div className="inline-flex items-center px-2 py-1 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-medium border border-slate-200 dark:border-slate-700 leading-snug">
                              {entry.category}
                            </div>
                          ) : (
                            <span className="text-xs text-slate-400">-</span>
                          )}
                        </td>
                      )}

                      {/* Description / Clinical Indication Column */}
                      <td className="py-2.5 px-4 hidden sm:table-cell align-top max-w-sm">
                        <div className="flex flex-col gap-1.5">
                          <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line break-words select-text">
                            {entry.description && entry.description.length > 250 && !expandedDesc[entry.code]
                              ? `${entry.description.slice(0, 240)}...`
                              : (entry.description || '-')}
                          </p>
                          {entry.description && entry.description.length > 250 && (
                            <button
                              onClick={() => setExpandedDesc(prev => ({ ...prev, [entry.code]: !prev[entry.code] }))}
                              className="text-[11px] font-bold text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 self-start cursor-pointer transition-colors"
                            >
                              {expandedDesc[entry.code]
                                ? 'Show less'
                                : `Show complete text (${entry.description.length.toLocaleString()} chars)`}
                            </button>
                          )}
                        </div>
                      </td>

                      {/* Dedicated Side Effects & Adverse Reactions column for Medicines */}
                      {isMedicine && (
                        <td className="py-2.5 px-4 hidden sm:table-cell align-top max-w-md">
                          <div className="flex flex-col gap-1.5 p-2.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-900/50">
                            <div className="flex items-center justify-between gap-1.5 text-[10px] font-bold text-amber-800 dark:text-amber-300">
                              <div className="flex items-center gap-1.5">
                                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                                <span>Reported Adverse Reactions:</span>
                              </div>
                              {entry.sideEffects && (
                                <span className="text-[10px] font-medium text-amber-700/80 dark:text-amber-400/80">
                                  {entry.sideEffects.length.toLocaleString()} chars
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line break-words select-text">
                              {entry.sideEffects && entry.sideEffects.length > 280 && !expandedSideEffects[entry.code]
                                ? `${entry.sideEffects.slice(0, 270)}...`
                                : (entry.sideEffects || 'Consult official FDA package insert for comprehensive adverse reactions profile.')}
                            </p>
                            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-amber-200/60 dark:border-amber-900/40">
                              {entry.sideEffects && entry.sideEffects.length > 280 && (
                                <button
                                  onClick={() => setExpandedSideEffects(prev => ({ ...prev, [entry.code]: !prev[entry.code] }))}
                                  className="text-[11px] font-bold text-amber-900 dark:text-amber-200 hover:underline cursor-pointer"
                                >
                                  {expandedSideEffects[entry.code]
                                    ? 'Show less'
                                    : `Show all ${entry.sideEffects.length.toLocaleString()} chars`}
                                </button>
                              )}
                              <button
                                onClick={() => {
                                  setSelectedMedicine(entry);
                                  setSelectedLabelSetId(entry.setId || '');
                                }}
                                className="ml-auto inline-flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-bold bg-amber-200/90 hover:bg-amber-300 dark:bg-amber-900/70 dark:hover:bg-amber-800 text-amber-950 dark:text-amber-100 transition-colors shadow-xs cursor-pointer"
                              >
                                <FileText className="w-3.5 h-3.5" />
                                <span>Full Package Insert (SPL)</span>
                              </button>
                            </div>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination Footer */}
        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/50 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="text-xs font-medium text-slate-500">
            Page <span className="font-bold text-slate-900 dark:text-white">{page}</span> of <span className="font-bold text-slate-900 dark:text-white">{totalPages}</span>
          </div>
          
          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage(1)}
              disabled={page === 1 || isLoading}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-white dark:hover:bg-slate-800 disabled:opacity-30 disabled:hover:bg-transparent transition-colors border border-transparent hover:border-slate-200 dark:hover:border-slate-700 shadow-sm disabled:shadow-none"
            >
              <ChevronsLeft className="w-4 h-4" />
            </button>
            <button
              onClick={() => setPage(p => Math.max(1, p - 1))}
              disabled={page === 1 || isLoading}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-white dark:hover:bg-slate-800 disabled:opacity-30 disabled:hover:bg-transparent transition-colors border border-transparent hover:border-slate-200 dark:hover:border-slate-700 shadow-sm disabled:shadow-none"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            
            <div className="flex items-center gap-1 px-2">
              {Array.from({ length: Math.min(5, totalPages) }, (_, i) => {
                let p = page - 2 + i;
                if (page <= 3) p = i + 1;
                else if (page >= totalPages - 2) p = totalPages - 4 + i;
                if (p < 1 || p > totalPages) return null;
                
                return (
                  <button
                    key={p}
                    onClick={() => setPage(p)}
                    disabled={isLoading}
                    className={`w-7 h-7 flex items-center justify-center rounded-lg text-xs font-bold transition-all ${
                      page === p
                        ? 'bg-blue-600 text-white shadow-sm shadow-blue-500/20'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800'
                    }`}
                  >
                    {p}
                  </button>
                );
              })}
            </div>

            <button
              onClick={() => setPage(p => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages || isLoading}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-white dark:hover:bg-slate-800 disabled:opacity-30 disabled:hover:bg-transparent transition-colors border border-transparent hover:border-slate-200 dark:hover:border-slate-700 shadow-sm disabled:shadow-none"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
            <button
              onClick={() => setPage(totalPages)}
              disabled={page >= totalPages || isLoading}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-white dark:hover:bg-slate-800 disabled:opacity-30 disabled:hover:bg-transparent transition-colors border border-transparent hover:border-slate-200 dark:hover:border-slate-700 shadow-sm disabled:shadow-none"
            >
              <ChevronsRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {/* 4. Complete DailyMed FDA Prescribing Information Modal */}
      {selectedMedicine && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6 animate-fadeIn">
          <div className="bg-white dark:bg-slate-900 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4 bg-slate-50/50 dark:bg-slate-900/50">
              <div className="flex items-start gap-3">
                <div className="p-2.5 rounded-lg bg-indigo-100 text-indigo-700 dark:bg-indigo-950/80 dark:text-indigo-300 mt-0.5">
                  <Pill className="w-6 h-6" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-xl font-black text-slate-900 dark:text-white">
                      {medicineDetails?.medicine_name || selectedMedicine.display}
                    </h2>
                    <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-blue-100 text-blue-800 dark:bg-blue-950/80 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                      FDA Structured Product Label (SPL)
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-xs text-slate-600 dark:text-slate-400">
                    {medicineDetails?.generic_name && (
                      <span>
                        <strong className="text-slate-800 dark:text-slate-200">Generic:</strong> {medicineDetails.generic_name}
                      </span>
                    )}
                    {medicineDetails?.manufacturer && (
                      <span className="inline-flex items-center gap-1">
                        <Building2 className="w-3.5 h-3.5 text-slate-400" />
                        <strong className="text-slate-800 dark:text-slate-200">Manufacturer:</strong> {medicineDetails.manufacturer}
                      </span>
                    )}
                    {medicineDetails?.rxcui && (
                      <span className="font-mono">
                        <strong className="text-slate-800 dark:text-slate-200">RxCUI:</strong> {medicineDetails.rxcui}
                      </span>
                    )}
                    {medicineDetails?.set_id && (
                      <span className="font-mono text-[11px]">
                        <strong className="text-slate-800 dark:text-slate-200">SET ID:</strong> {medicineDetails.set_id}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                {medicineDetails?.set_id && (
                  <a
                    href={`https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${medicineDetails.set_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 transition-colors"
                  >
                    <span>View on DailyMed</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
                <button
                  onClick={() => {
                    setSelectedMedicine(null);
                    setMedicineDetails(null);
                    setSelectedLabelSetId('');
                  }}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Manufacturer Label Selection Switcher if multiple SPLs available */}
            {medicineDetails?.available_labels && medicineDetails.available_labels.length > 1 && (
              <div className="px-5 py-2.5 bg-indigo-50/70 dark:bg-indigo-950/30 border-b border-indigo-100 dark:border-indigo-900/40 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2 text-indigo-900 dark:text-indigo-200 font-semibold">
                  <Database className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  <span>Manufacturer Label Version ({medicineDetails.available_labels.length} records in DailyMed):</span>
                </div>
                <select
                  value={selectedLabelSetId || medicineDetails.set_id}
                  onChange={(e) => setSelectedLabelSetId(e.target.value)}
                  className="bg-white dark:bg-slate-900 border border-indigo-200 dark:border-indigo-800 rounded-lg px-3 py-1.5 text-xs text-slate-800 dark:text-slate-200 font-medium focus:outline-none focus:ring-2 focus:ring-indigo-500/30 max-w-md truncate"
                >
                  {medicineDetails.available_labels.map((lbl) => (
                    <option key={lbl.setId} value={lbl.setId}>
                      {lbl.title} ({lbl.publishedDate || 'Official'})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Tab Navigation */}
            <div className="px-5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto flex items-center gap-1 py-1.5">
              {[
                { id: 'indications', label: 'Indications & Usage', icon: BookOpen },
                {
                  id: 'adverse',
                  label: 'Adverse Reactions / Side Effects',
                  icon: AlertTriangle,
                  badge: medicineDetails?.adverse_reactions ? `${medicineDetails.adverse_reactions.length.toLocaleString()} chars` : undefined,
                  highlight: true,
                },
                { id: 'dosage', label: 'Dosage & Admin', icon: HeartPulse },
                { id: 'warnings', label: 'Warnings & Precautions', icon: ShieldAlert },
                { id: 'contra', label: 'Contraindications', icon: X },
                { id: 'interactions', label: 'Interactions', icon: Sparkles },
                { id: 'pharmacology', label: 'Clinical Pharmacology', icon: Info },
                { id: 'populations', label: 'Specific Populations', icon: Pill },
                { id: 'overdose', label: 'Overdose', icon: AlertTriangle },
                { id: 'elements', label: 'Product Data Elements', icon: Database },
              ].map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id as any)}
                    className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold whitespace-nowrap transition-all cursor-pointer ${
                      isActive
                        ? tab.highlight
                          ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/80 dark:text-amber-200 border border-amber-300 dark:border-amber-800 shadow-xs'
                          : 'bg-indigo-600 text-white shadow-xs shadow-indigo-500/20'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{tab.label}</span>
                    {tab.badge && (
                      <span className="ml-1 px-1.5 py-0.2 rounded text-[10px] font-mono bg-amber-200/80 text-amber-900 dark:bg-amber-900 dark:text-amber-100">
                        {tab.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Modal Body / Active Tab Content */}
            <div className="p-6 overflow-y-auto flex-1 text-slate-800 dark:text-slate-200 leading-relaxed space-y-4">
              {loadingDetails ? (
                <div className="py-16 flex flex-col items-center justify-center gap-3 text-slate-400">
                  <RefreshCw className="w-7 h-7 animate-spin text-indigo-500" />
                  <p className="text-xs font-medium animate-pulse">
                    Parsing complete DailyMed SPL XML and extracting clinical sections...
                  </p>
                </div>
              ) : !medicineDetails ? (
                <div className="py-16 text-center text-slate-400 text-xs">
                  No detailed package insert returned for this medicine record.
                </div>
              ) : (
                <>
                  {/* Boxed Warning Banner if present */}
                  {medicineDetails.boxed_warning && (
                    <div className="p-4 rounded-xl bg-rose-50 dark:bg-rose-950/40 border-2 border-rose-400 dark:border-rose-800 space-y-2">
                      <div className="flex items-center gap-2 text-rose-800 dark:text-rose-200 font-black text-xs uppercase tracking-wide">
                        <ShieldAlert className="w-4 h-4 text-rose-600 dark:text-rose-400" />
                        <span>FDA Boxed Warning</span>
                      </div>
                      <p className="text-xs text-rose-950 dark:text-rose-100 whitespace-pre-line leading-relaxed font-medium">
                        {medicineDetails.boxed_warning}
                      </p>
                    </div>
                  )}

                  {/* Tab 1: Indications & Usage */}
                  {activeTab === 'indications' && (
                    <div className="space-y-3">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        1 Indications & Usage
                      </h3>
                      {medicineDetails.clinical_indications ? (
                        <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed select-text font-sans">
                          {medicineDetails.clinical_indications}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400 italic">No specific clinical indications section recorded.</p>
                      )}

                      {medicineDetails.description && (
                        <div className="mt-4 space-y-2">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300 uppercase tracking-wide">
                            Chemical & Formulation Description
                          </h4>
                          <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed select-text font-sans">
                            {medicineDetails.description}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Tab 2: Adverse Reactions / Side Effects */}
                  {activeTab === 'adverse' && (
                    <div className="space-y-3">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-black text-amber-900 dark:text-amber-200 uppercase tracking-wider flex items-center gap-2">
                          <AlertTriangle className="w-4 h-4 text-amber-600" />
                          <span>6 Adverse Reactions & Comprehensive Side Effects</span>
                        </h3>
                        {medicineDetails.adverse_reactions && (
                          <span className="text-xs font-bold text-amber-800 dark:text-amber-300 bg-amber-100 dark:bg-amber-950/80 px-2 py-0.5 rounded border border-amber-300 dark:border-amber-800">
                            Complete Official Text: {medicineDetails.adverse_reactions.length.toLocaleString()} characters
                          </span>
                        )}
                      </div>
                      {medicineDetails.adverse_reactions ? (
                        <div className="p-4 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-900/60 text-xs text-slate-800 dark:text-slate-200 whitespace-pre-line leading-relaxed select-text font-sans max-h-[500px] overflow-y-auto">
                          {medicineDetails.adverse_reactions}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400 italic">No adverse reactions reported in this label.</p>
                      )}
                    </div>
                  )}

                  {/* Tab 3: Dosage & Administration */}
                  {activeTab === 'dosage' && (
                    <div className="space-y-3">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        2 Dosage & Administration
                      </h3>
                      {medicineDetails.dosage_and_administration ? (
                        <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed select-text font-sans max-h-[500px] overflow-y-auto">
                          {medicineDetails.dosage_and_administration}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400 italic">No dosage instructions recorded in this label.</p>
                      )}
                    </div>
                  )}

                  {/* Tab 4: Warnings & Precautions */}
                  {activeTab === 'warnings' && (
                    <div className="space-y-3">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        5 Warnings & Precautions
                      </h3>
                      {medicineDetails.warnings ? (
                        <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed select-text font-sans max-h-[500px] overflow-y-auto">
                          {medicineDetails.warnings}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400 italic">No specific warnings recorded in this label.</p>
                      )}
                    </div>
                  )}

                  {/* Tab 5: Contraindications */}
                  {activeTab === 'contra' && (
                    <div className="space-y-3">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        4 Contraindications
                      </h3>
                      {medicineDetails.contraindications ? (
                        <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed select-text font-sans">
                          {medicineDetails.contraindications}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400 italic">No specific contraindications recorded in this label.</p>
                      )}
                    </div>
                  )}

                  {/* Tab 6: Drug Interactions */}
                  {activeTab === 'interactions' && (
                    <div className="space-y-3">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        7 Drug Interactions
                      </h3>
                      {medicineDetails.drug_interactions ? (
                        <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed select-text font-sans max-h-[500px] overflow-y-auto">
                          {medicineDetails.drug_interactions}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400 italic">No specific drug interactions recorded in this label.</p>
                      )}
                    </div>
                  )}

                  {/* Tab 7: Clinical Pharmacology */}
                  {activeTab === 'pharmacology' && (
                    <div className="space-y-4">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        12 Clinical Pharmacology
                      </h3>
                      {medicineDetails.mechanism_of_action && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">12.1 Mechanism of Action</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed">
                            {medicineDetails.mechanism_of_action}
                          </div>
                        </div>
                      )}
                      {medicineDetails.pharmacodynamics && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">12.2 Pharmacodynamics</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed">
                            {medicineDetails.pharmacodynamics}
                          </div>
                        </div>
                      )}
                      {medicineDetails.pharmacokinetics && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">12.3 Pharmacokinetics</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed max-h-[300px] overflow-y-auto">
                            {medicineDetails.pharmacokinetics}
                          </div>
                        </div>
                      )}
                      {medicineDetails.clinical_pharmacology && !medicineDetails.mechanism_of_action && (
                        <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed max-h-[500px] overflow-y-auto">
                          {medicineDetails.clinical_pharmacology}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Tab 8: Specific Populations */}
                  {activeTab === 'populations' && (
                    <div className="space-y-4">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        8 Use in Specific Populations
                      </h3>
                      {medicineDetails.pregnancy && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">8.1 Pregnancy</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed max-h-[250px] overflow-y-auto">
                            {medicineDetails.pregnancy}
                          </div>
                        </div>
                      )}
                      {medicineDetails.breastfeeding && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">8.2 Lactation / Nursing Mothers</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed">
                            {medicineDetails.breastfeeding}
                          </div>
                        </div>
                      )}
                      {medicineDetails.pediatric_use && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">8.4 Pediatric Use</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed">
                            {medicineDetails.pediatric_use}
                          </div>
                        </div>
                      )}
                      {medicineDetails.geriatric_use && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">8.5 Geriatric Use</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed">
                            {medicineDetails.geriatric_use}
                          </div>
                        </div>
                      )}
                      {medicineDetails.renal_impairment && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">Renal Impairment</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed">
                            {medicineDetails.renal_impairment}
                          </div>
                        </div>
                      )}
                      {medicineDetails.hepatic_impairment && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">Hepatic Impairment</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed">
                            {medicineDetails.hepatic_impairment}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Tab 9: Overdose */}
                  {activeTab === 'overdose' && (
                    <div className="space-y-3">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        10 Overdosage & Toxicological Action
                      </h3>
                      {medicineDetails.overdose ? (
                        <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed select-text font-sans max-h-[500px] overflow-y-auto">
                          {medicineDetails.overdose}
                        </div>
                      ) : (
                        <p className="text-xs text-slate-400 italic">No specific overdosage information recorded in this label.</p>
                      )}
                    </div>
                  )}

                  {/* Tab 10: Product Data Elements */}
                  {activeTab === 'elements' && (
                    <div className="space-y-4">
                      <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                        SPL Product Data Elements (LOINC 48780-1)
                      </h3>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
                          <span className="font-bold text-slate-500 block mb-1">Active Ingredients:</span>
                          <div className="flex flex-wrap gap-1">
                            {medicineDetails.active_ingredients?.map((ing, i) => (
                              <span key={i} className="px-2 py-0.5 rounded bg-blue-100 dark:bg-blue-950/70 text-blue-800 dark:text-blue-300 font-semibold">
                                {ing}
                              </span>
                            )) || '-'}
                          </div>
                        </div>

                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
                          <span className="font-bold text-slate-500 block mb-1">Product Strength:</span>
                          <div className="flex flex-wrap gap-1">
                            {medicineDetails.strength?.map((str, i) => (
                              <span key={i} className="px-2 py-0.5 rounded bg-emerald-100 dark:bg-emerald-950/70 text-emerald-800 dark:text-emerald-300 font-semibold">
                                {str}
                              </span>
                            )) || '-'}
                          </div>
                        </div>

                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
                          <span className="font-bold text-slate-500 block mb-1">Dosage Form:</span>
                          <div className="flex flex-wrap gap-1">
                            {medicineDetails.dosage_form?.map((df, i) => (
                              <span key={i} className="px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-200 font-medium">
                                {df}
                              </span>
                            )) || '-'}
                          </div>
                        </div>

                        <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700">
                          <span className="font-bold text-slate-500 block mb-1">Route of Administration:</span>
                          <div className="flex flex-wrap gap-1">
                            {medicineDetails.route?.map((rt, i) => (
                              <span key={i} className="px-2 py-0.5 rounded bg-purple-100 dark:bg-purple-950/70 text-purple-800 dark:text-purple-300 font-semibold">
                                {rt}
                              </span>
                            )) || '-'}
                          </div>
                        </div>
                      </div>

                      {medicineDetails.how_supplied && (
                        <div className="space-y-1 mt-3">
                          <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">How Supplied / Storage & Handling</h4>
                          <div className="p-3 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 text-xs whitespace-pre-line leading-relaxed max-h-[250px] overflow-y-auto">
                            {medicineDetails.how_supplied}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Modal Footer with Source Attribution and Medical Disclaimer */}
            <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/70 flex flex-col sm:flex-row items-center justify-between gap-3 text-[11px] text-slate-500">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold text-slate-700 dark:text-slate-300">Sources:</span>
                {medicineDetails?.sources?.map((s, idx) => (
                  <span
                    key={idx}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-mono text-[10px]"
                  >
                    <CheckCircle2 className="w-3 h-3 text-emerald-500" />
                    <span>{s.source}</span>
                    {s.setId && <span className="opacity-75">({s.setId.slice(0, 8)}...)</span>}
                  </span>
                )) || <span>DailyMed SPL Repository</span>}
              </div>

              <div className="text-[10px] text-slate-400 text-center sm:text-right max-w-md">
                Official FDA SPL Drug Label retrieved via NLM DailyMed API. Strictly for clinical reference and verification. Not a substitute for professional medical advice.
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
