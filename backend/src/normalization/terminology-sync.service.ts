import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PostgresService } from '../database/postgres.service';
import { NIDDK_RESOURCES_DATA } from './data/niddk-resources.data';
import { NICE_GUIDELINES_DATA } from './data/nice-guidelines.data';
import { CLINICAL_FHIR_DATA, CLINICAL_PROCEDURES_DATA } from './data/clinical-terminologies.data';

export interface SyncRunSummary {
  startedAt: string;
  completedAt: string;
  durationMs: number;
  results: Record<string, { fetched: number; updated: number; status: 'ok' | 'error'; error?: string }>;
}

@Injectable()
export class TerminologySyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TerminologySyncService.name);
  private isSyncing = false;
  private lastSyncSummary: SyncRunSummary | null = null;
  private dailyTimer: NodeJS.Timeout | null = null;

  constructor(private readonly postgres: PostgresService) {}

  onModuleInit() {
    this.scheduleNextDailySync();
  }

  onModuleDestroy() {
    if (this.dailyTimer) {
      clearTimeout(this.dailyTimer);
      this.dailyTimer = null;
    }
  }

  /**
   * Schedules the next daily sync at 02:00 AM local server time using native Node timers
   * (100% CommonJS & Node 20 compatible).
   */
  private scheduleNextDailySync() {
    const now = new Date();
    const next2Am = new Date(now);
    next2Am.setHours(2, 0, 0, 0);
    if (next2Am.getTime() <= now.getTime()) {
      next2Am.setDate(next2Am.getDate() + 1);
    }
    const delayMs = next2Am.getTime() - now.getTime();
    this.dailyTimer = setTimeout(async () => {
      this.logger.log('Starting scheduled 2:00 AM daily terminology sync...');
      await this.runDailySync().catch(err => this.logger.error(`Daily sync error: ${err.message}`));
      this.scheduleNextDailySync();
    }, delayMs);
    if (this.dailyTimer.unref) {
      this.dailyTimer.unref();
    }
  }

  private computeHash(payload: any): string {
    return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  async runDailySync(): Promise<SyncRunSummary> {
    if (this.isSyncing) {
      this.logger.warn('Daily sync is already in progress. Skipping duplicate trigger.');
      return (
        this.lastSyncSummary || {
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 0,
          results: {},
        }
      );
    }

    this.isSyncing = true;
    const startMs = Date.now();
    const startedAt = new Date(startMs).toISOString();
    const results: SyncRunSummary['results'] = {};

    try {
      results.dicom = await this.syncDicom();
      results.ucum = await this.syncUcum();
      results.loinc = await this.syncLoinc();
      results.dailymed = await this.syncCachedDailyMedLabels();
      results.icd11 = await this.syncIcd11();
      results.niddk = await this.syncStaticDataset('niddk', NIDDK_RESOURCES_DATA, r => r.id || r.title);
      results.nice = await this.syncStaticDataset('nice', NICE_GUIDELINES_DATA, r => r.id || r.code || r.title);
      results.fhir = await this.syncStaticDataset('fhir', CLINICAL_FHIR_DATA, r => r.code);
      results.procedures = await this.syncStaticDataset('procedures', CLINICAL_PROCEDURES_DATA, r => r.code);
    } finally {
      this.isSyncing = false;
    }

    const completedAt = new Date().toISOString();
    const summary: SyncRunSummary = {
      startedAt,
      completedAt,
      durationMs: Date.now() - startMs,
      results,
    };
    this.lastSyncSummary = summary;
    this.logger.log(`Daily terminology sync completed in ${summary.durationMs}ms.`);
    return summary;
  }

  async getSyncStatus() {
    const dbStats = await this.postgres.getTerminologySyncStats();
    return {
      isSyncing: this.isSyncing,
      schedule: 'Daily at 02:00 AM (EVERY_DAY_AT_2AM)',
      lastRun: this.lastSyncSummary,
      databaseCache: dbStats,
    };
  }

  private async syncDicom(): Promise<{ fetched: number; updated: number; status: 'ok' | 'error'; error?: string }> {
    try {
      const res = await fetch(
        'https://raw.githubusercontent.com/innolitics/dicom-standard/master/standard/ciods.json',
        { signal: AbortSignal.timeout(8000) },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ciods = await res.json();
      if (!Array.isArray(ciods)) throw new Error('Invalid DICOM JSON');

      let updated = 0;
      for (const item of ciods) {
        const key = item.id || item.name;
        if (!key) continue;
        const hash = this.computeHash(item);
        const { changed } = await this.postgres.upsertTerminologyCache('dicom', String(key), item, hash);
        if (changed) updated++;
      }
      return { fetched: ciods.length, updated, status: 'ok' };
    } catch (e: any) {
      this.logger.warn(`DICOM sync failed: ${e.message}`);
      return { fetched: 0, updated: 0, status: 'error', error: e.message };
    }
  }

  private async syncUcum(): Promise<{ fetched: number; updated: number; status: 'ok' | 'error'; error?: string }> {
    try {
      const res = await fetch('https://clinicaltables.nlm.nih.gov/api/ucum/v3/search?terms=m&maxList=100', {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const codes: string[] = Array.isArray(json?.[1]) ? json[1] : [];
      const displays: any[] = Array.isArray(json?.[3]) ? json[3] : [];

      let updated = 0;
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        const payload = { code, display: displays[i]?.[1] || code, category: displays[i]?.[2] || 'UCUM Unit' };
        const hash = this.computeHash(payload);
        const { changed } = await this.postgres.upsertTerminologyCache('ucum', code, payload, hash);
        if (changed) updated++;
      }
      return { fetched: codes.length, updated, status: 'ok' };
    } catch (e: any) {
      this.logger.warn(`UCUM sync failed: ${e.message}`);
      return { fetched: 0, updated: 0, status: 'error', error: e.message };
    }
  }

  private async syncLoinc(): Promise<{ fetched: number; updated: number; status: 'ok' | 'error'; error?: string }> {
    try {
      const res = await fetch('https://clinicaltables.nlm.nih.gov/api/loinc_items/v3/search?terms=glucose&maxList=50', {
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const codes: string[] = Array.isArray(json?.[1]) ? json[1] : [];
      const displays: any[] = Array.isArray(json?.[3]) ? json[3] : [];

      let updated = 0;
      for (let i = 0; i < codes.length; i++) {
        const code = codes[i];
        const payload = { code, display: displays[i]?.[0] || code };
        const hash = this.computeHash(payload);
        const { changed } = await this.postgres.upsertTerminologyCache('loinc', code, payload, hash);
        if (changed) updated++;
      }
      return { fetched: codes.length, updated, status: 'ok' };
    } catch (e: any) {
      this.logger.warn(`LOINC sync failed: ${e.message}`);
      return { fetched: 0, updated: 0, status: 'error', error: e.message };
    }
  }

  private async syncStaticDataset(
    source: string,
    dataset: any[],
    getKey: (item: any) => string,
  ): Promise<{ fetched: number; updated: number; status: 'ok' | 'error'; error?: string }> {
    try {
      const seen = new Map<string, { recordKey: string; data: any; contentHash: string }>();
      for (const item of dataset) {
        const rawKey = getKey(item);
        if (!rawKey) continue;
        const key = String(rawKey).slice(0, 255);
        seen.set(key, { recordKey: key, data: item, contentHash: this.computeHash(item) });
      }
      const items = Array.from(seen.values());

      const { updated } = await this.postgres.upsertTerminologyCacheBatch(source, items);
      return { fetched: items.length, updated, status: 'ok' };
    } catch (e: any) {
      this.logger.warn(`${source.toUpperCase()} sync failed: ${e.message}`);
      return { fetched: 0, updated: 0, status: 'error', error: e.message };
    }
  }

  private async syncIcd11(): Promise<{ fetched: number; updated: number; status: 'ok' | 'error'; error?: string }> {
    try {
      const candidates = [
        path.resolve(__dirname, 'data', 'icd11-full-diseases.json'),
        path.resolve(process.cwd(), 'src', 'normalization', 'data', 'icd11-full-diseases.json'),
        path.resolve(process.cwd(), 'backend', 'src', 'normalization', 'data', 'icd11-full-diseases.json'),
      ];
      const filePath = candidates.find(p => fs.existsSync(p));
      if (!filePath) {
        return { fetched: 0, updated: 0, status: 'error', error: 'icd11-full-diseases.json not found' };
      }
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const diseases: any[] = Array.isArray(raw) ? raw : (raw.diseases || []);
      const items = diseases
        .map(d => {
          const key = d.code || d.uri || d.title;
          if (!key) return null;
          return { recordKey: String(key), data: d, contentHash: this.computeHash(d) };
        })
        .filter((x): x is { recordKey: string; data: any; contentHash: string } => x !== null);

      const { updated } = await this.postgres.upsertTerminologyCacheBatch('icd11', items);
      return { fetched: items.length, updated, status: 'ok' };
    } catch (e: any) {
      this.logger.warn(`ICD-11 sync failed: ${e.message}`);
      return { fetched: 0, updated: 0, status: 'error', error: e.message };
    }
  }

  /**
   * Smart Delta Sync for DailyMed: checks cached drugs in PostgreSQL and refreshes if DailyMed published a newer version.
   */
  private async syncCachedDailyMedLabels(): Promise<{ fetched: number; updated: number; status: 'ok' | 'error'; error?: string }> {
    try {
      const cached = await this.postgres.getTerminologyCacheBySource('dailymed');
      let updated = 0;
      for (const entry of cached) {
        const setId = entry.data?.set_id;
        if (!setId) continue;
        try {
          const res = await fetch(`https://dailymed.nlm.nih.gov/dailymed/services/v2/spls/${setId}.json`, {
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) continue;
          const meta = await res.json();
          const publishedDate = meta?.data?.published_date;
          if (publishedDate && entry.data?.published_date && publishedDate !== entry.data.published_date) {
            entry.data.published_date = publishedDate;
            const hash = this.computeHash(entry.data);
            const { changed } = await this.postgres.upsertTerminologyCache('dailymed', entry.recordKey, entry.data, hash);
            if (changed) updated++;
          }
        } catch {
          // Skip individual timeout without failing batch
        }
      }
      return { fetched: cached.length, updated, status: 'ok' };
    } catch (e: any) {
      this.logger.warn(`DailyMed delta sync failed: ${e.message}`);
      return { fetched: 0, updated: 0, status: 'error', error: e.message };
    }
  }
}
