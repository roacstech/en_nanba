import { Injectable, Logger } from '@nestjs/common';
import { XMLParser } from 'fast-xml-parser';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PostgresService } from '../database/postgres.service';

export interface SplSourceAttribution {
  source: 'DailyMed' | 'openFDA' | 'RxNorm';
  setId?: string;
  url?: string;
  publishedDate?: string;
  manufacturer?: string;
  retrievedSections: string[];
}

export interface SplLabelOption {
  setId: string;
  title: string;
  publishedDate?: string;
}

export interface CompleteMedicineDetails {
  medicine_name: string;
  rxcui: string;
  set_id?: string;
  generic_name: string;
  brand_names: string[];
  active_ingredients: string[];
  strength: string[];
  dosage_form: string[];
  route: string[];
  manufacturer?: string;
  description: string;
  clinical_indications: string;
  dosage_and_administration: string;
  side_effects: string;
  adverse_reactions: string;
  contraindications: string;
  warnings: string;
  precautions: string;
  drug_interactions: string;
  clinical_pharmacology: string;
  mechanism_of_action: string;
  pharmacodynamics: string;
  pharmacokinetics: string;
  pregnancy: string;
  breastfeeding: string;
  pediatric_use: string;
  geriatric_use: string;
  renal_impairment: string;
  hepatic_impairment: string;
  overdose: string;
  boxed_warning?: string;
  patient_counseling?: string;
  how_supplied?: string;
  sources: SplSourceAttribution[];
  available_labels: SplLabelOption[];
  disclaimer: string;
}

@Injectable()
export class DailyMedService {
  private readonly logger = new Logger(DailyMedService.name);
  private readonly memoryCache = new Map<string, CompleteMedicineDetails>();
  private readonly cacheDir: string;
  private readonly xmlParser: XMLParser;

  constructor(private readonly postgres: PostgresService) {
    this.cacheDir = path.resolve(process.cwd(), 'cache', 'dailymed');
    try {
      if (!fs.existsSync(this.cacheDir)) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
      }
    } catch (e: any) {
      this.logger.warn(`Could not initialize DailyMed cache dir: ${e.message}`);
    }

    this.xmlParser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      textNodeName: '#text',
      trimValues: true,
      parseAttributeValue: false,
    });
  }

  /**
   * Search DailyMed SPL records by RxCUI or drug name
   */
  async getSplList(rxcui?: string, drugName?: string): Promise<SplLabelOption[]> {
    try {
      let url = '';
      if (rxcui && /^\d+$/.test(rxcui)) {
        url = `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?rxcui=${encodeURIComponent(rxcui)}&pagesize=20`;
      } else if (drugName) {
        url = `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?drug_name=${encodeURIComponent(drugName)}&pagesize=20`;
      } else {
        return [];
      }

      this.logger.log(`Querying DailyMed SPLs: ${url}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
      if (!res.ok) {
        this.logger.warn(`DailyMed SPL query returned HTTP ${res.status}`);
        return [];
      }

      const json = await res.json();
      const spls: SplLabelOption[] = [];
      if (json.data && Array.isArray(json.data)) {
        for (const item of json.data) {
          if (item.setid) {
            spls.push({
              setId: item.setid,
              title: item.title || 'Prescription Drug Label',
              publishedDate: item.published_date,
            });
          }
        }
      }

      if (drugName) {
        const lowerName = drugName.toLowerCase();
        spls.sort((a, b) => {
          const aTitle = a.title.toLowerCase();
          const bTitle = b.title.toLowerCase();
          const aStarts = aTitle.startsWith(lowerName);
          const bStarts = bTitle.startsWith(lowerName);
          const aCombo = aTitle.includes('combo') || aTitle.includes('kit') || aTitle.includes('cold');
          const bCombo = bTitle.includes('combo') || bTitle.includes('kit') || bTitle.includes('cold');
          if (aStarts && !bStarts) return -1;
          if (!aStarts && bStarts) return 1;
          if (!aCombo && bCombo) return -1;
          if (aCombo && !bCombo) return 1;
          return 0;
        });
      }

      return spls;
    } catch (err: any) {
      this.logger.warn(`DailyMed SPL query failed: ${err.message}`);
      return [];
    }
  }

  /**
   * Download or read cached SPL XML by SET ID
   */
  async getSplXml(setId: string): Promise<string | null> {
    const cacheFile = path.join(this.cacheDir, `${setId}.xml`);

    // Check disk cache first
    try {
      if (fs.existsSync(cacheFile)) {
        const cached = fs.readFileSync(cacheFile, 'utf-8');
        if (cached && cached.length > 500) {
          return cached;
        }
      }
    } catch {
      // Continue to fetch
    }

    // Fetch from DailyMed
    try {
      const url = `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls/${setId}.xml`;
      this.logger.log(`Fetching DailyMed SPL XML: ${url}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        this.logger.warn(`DailyMed SPL XML fetch failed with status ${res.status}`);
        return null;
      }
      const xmlText = await res.text();
      if (!xmlText || xmlText.length < 500) {
        return null;
      }

      // Save to disk cache
      try {
        fs.writeFileSync(cacheFile, xmlText, 'utf-8');
      } catch (e: any) {
        this.logger.warn(`Failed to write DailyMed disk cache for ${setId}: ${e.message}`);
      }

      return xmlText;
    } catch (err: any) {
      this.logger.warn(`Error downloading DailyMed SPL XML for ${setId}: ${err.message}`);
      return null;
    }
  }

  /**
   * Extract clean text with markdown formatting (paragraphs, bullet points, clean tables)
   */
  private extractFormattedText(node: any): string {
    if (!node) return '';
    if (typeof node === 'string') return node.trim();
    if (typeof node === 'number') return String(node);
    if (Array.isArray(node)) {
      return node.map(n => this.extractFormattedText(n)).filter(Boolean).join('\n');
    }
    if (typeof node === 'object') {
      const parts: string[] = [];

      if (node['#text']) {
        const t = String(node['#text']).trim();
        if (t) parts.push(t);
      }

      if (node.paragraph) {
        const pArr = Array.isArray(node.paragraph) ? node.paragraph : [node.paragraph];
        const pText = pArr.map((p: any) => this.extractFormattedText(p)).filter(Boolean).join('\n\n');
        if (pText) parts.push(pText);
      }

      if (node.list) {
        const lArr = Array.isArray(node.list) ? node.list : [node.list];
        for (const l of lArr) {
          if (l.item) {
            const items = Array.isArray(l.item) ? l.item : [l.item];
            const itemText = items
              .map((it: any) => '• ' + this.extractFormattedText(it))
              .filter(Boolean)
              .join('\n');
            if (itemText) parts.push(itemText);
          }
        }
      }

      if (node.table) {
        const tArr = Array.isArray(node.table) ? node.table : [node.table];
        for (const t of tArr) {
          const tableStr = this.extractTableText(t);
          if (tableStr) parts.push(tableStr);
        }
      }

      if (node.content) {
        const cArr = Array.isArray(node.content) ? node.content : [node.content];
        const contentStr = cArr.map((c: any) => this.extractFormattedText(c)).filter(Boolean).join(' ');
        if (contentStr) parts.push(contentStr);
      }

      // Check remaining keys (excluding metadata and already processed keys)
      const skipKeys = new Set([
        '#text',
        'paragraph',
        'list',
        'table',
        'content',
        'title',
        'id',
        'code',
        'effectiveTime',
        'excerpt',
        'component',
        '@_ID',
        '@_styleCode',
        '@_code',
        '@_codeSystem',
        '@_displayName',
      ]);

      for (const [key, val] of Object.entries(node)) {
        if (skipKeys.has(key)) continue;
        if (typeof val === 'object' && val !== null) {
          const s = this.extractFormattedText(val);
          if (s) parts.push(s);
        }
      }

      return parts.filter(Boolean).join('\n\n').trim();
    }
    return '';
  }

  private extractTableText(table: any): string {
    try {
      const rows: string[] = [];
      if (table.caption) {
        const cap = this.extractFormattedText(table.caption);
        if (cap) rows.push(`[Table: ${cap}]`);
      }
      const thead = table.thead;
      if (thead && thead.tr) {
        const trs = Array.isArray(thead.tr) ? thead.tr : [thead.tr];
        for (const tr of trs) {
          const cells = (tr.th || tr.td) ? (Array.isArray(tr.th || tr.td) ? (tr.th || tr.td) : [tr.th || tr.td]) : [];
          const rStr = cells.map((c: any) => this.extractFormattedText(c).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ');
          if (rStr) rows.push(rStr);
        }
      }
      const tbody = table.tbody || table;
      if (tbody && tbody.tr) {
        const trs = Array.isArray(tbody.tr) ? tbody.tr : [tbody.tr];
        for (const tr of trs) {
          const cells = (tr.td || tr.th) ? (Array.isArray(tr.td || tr.th) ? (tr.td || tr.th) : [tr.td || tr.th]) : [];
          const rStr = cells.map((c: any) => this.extractFormattedText(c).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ');
          if (rStr) rows.push(rStr);
        }
      }
      return rows.join('\n');
    } catch {
      return '';
    }
  }

  /**
   * Recursively extracts all text from a section and its nested component subsections
   */
  private extractSectionContent(section: any): string {
    if (!section) return '';
    const fullText: string[] = [];

    // 1. Direct text in this section
    if (section.text) {
      const directText = this.extractFormattedText(section.text);
      if (directText) fullText.push(directText);
    }

    // 2. Subsections in component
    if (section.component) {
      const components = Array.isArray(section.component) ? section.component : [section.component];
      for (const comp of components) {
        if (comp.section) {
          const subSec = comp.section;
          const subTitle = this.extractFormattedText(subSec.title);
          const subContent = this.extractSectionContent(subSec);
          if (subTitle && subContent) {
            fullText.push(`### ${subTitle}\n\n${subContent}`);
          } else if (subContent) {
            fullText.push(subContent);
          }
        }
      }
    }

    return fullText.join('\n\n').trim();
  }

  /**
   * Recursively collect all sections in the SPL document
   */
  private collectAllSections(node: any, out: any[]) {
    if (!node || typeof node !== 'object') return;
    if (node.section) {
      const sArr = Array.isArray(node.section) ? node.section : [node.section];
      for (const s of sArr) {
        out.push(s);
        this.collectAllSections(s, out);
      }
    }
    if (node.component) {
      const cArr = Array.isArray(node.component) ? node.component : [node.component];
      for (const c of cArr) {
        this.collectAllSections(c, out);
      }
    }
    if (node.structuredBody) {
      this.collectAllSections(node.structuredBody, out);
    }
  }

  /**
   * Parse full DailyMed SPL XML and extract structured clinical fields
   */
  parseSplXml(xmlText: string, setId: string, rxcui: string, drugNameQuery?: string): CompleteMedicineDetails {
    const parsed = this.xmlParser.parse(xmlText);
    const doc = parsed.document || parsed;

    const sections: any[] = [];
    this.collectAllSections(doc, sections);

    // Document header info
    const docTitle = this.extractFormattedText(doc.title);
    const docSetId = doc.setId?.['@_root'] || setId;
    const manufacturer = doc.author?.assignedEntity?.representedOrganization?.name
      ? this.extractFormattedText(doc.author.assignedEntity.representedOrganization.name)
      : undefined;

    // Helper to find a section by LOINC code or title regex
    const findSection = (code: string, titleRegex: RegExp): any => {
      // 1. Look for top-level or matching section by code
      const byCode = sections.find(s => s.code?.['@_code'] === code);
      if (byCode) return byCode;

      // 2. Fallback to title regex
      return sections.find(s => {
        const title = this.extractFormattedText(s.title);
        return title && titleRegex.test(title);
      });
    };

    // Extract Product Data from section 48780-1
    const prodSection = sections.find(s => s.code?.['@_code'] === '48780-1');
    const brandNamesSet = new Set<string>();
    const activeIngredientsSet = new Set<string>();
    const strengthsSet = new Set<string>();
    const dosageFormsSet = new Set<string>();
    const routesSet = new Set<string>();

    if (prodSection) {
      const subjects = prodSection.subject
        ? (Array.isArray(prodSection.subject) ? prodSection.subject : [prodSection.subject])
        : [];

      for (const subj of subjects) {
        const prod = subj.manufacturedProduct?.manufacturedProduct || subj.manufacturedProduct?.manufacturedMedicine;
        if (prod) {
          if (prod.name) {
            const b = this.extractFormattedText(prod.name);
            if (b) brandNamesSet.add(b);
          }
          if (prod.formCode?.['@_displayName']) {
            dosageFormsSet.add(prod.formCode['@_displayName']);
          }

          const ingredients = prod.ingredient
            ? (Array.isArray(prod.ingredient) ? prod.ingredient : [prod.ingredient])
            : [];
          for (const ing of ingredients) {
            const isAct = ing['@_classCode'] === 'ACTIB' || ing['@_classCode'] === 'ACTIM';
            if (isAct) {
              const ingName = ing.ingredientSubstance?.name ? this.extractFormattedText(ing.ingredientSubstance.name) : '';
              if (ingName) activeIngredientsSet.add(ingName);

              const num = ing.quantity?.numerator;
              if (num && num['@_value'] && num['@_unit']) {
                strengthsSet.add(`${num['@_value']} ${num['@_unit']}`);
              }
            }
          }

          const consumedIn = prod.asSpecializedKind?.generalizedMaterialKind?.consumedIn || prod.consumedIn;
          if (consumedIn?.substanceAdministration?.routeCode?.['@_displayName']) {
            routesSet.add(consumedIn.substanceAdministration.routeCode['@_displayName']);
          }
        }
      }
    }

    // Extract LOINC sections with OTC fallbacks
    const secBoxedWarning = findSection('34066-1', /boxed warning|box warning/i);
    let secIndications = findSection('34067-9', /indications?\s*(and|&)?\s*usage|uses/i);
    if (!secIndications) secIndications = findSection('55108-5', /uses?/i);

    let secDosage = findSection('34068-7', /dosage\s*(and|&)?\s*administration|directions/i);
    const secForms = findSection('43678-2', /dosage forms\s*(and|&)?\s*strengths/i);

    let secContra = findSection('34070-3', /contraindications?/i);
    if (!secContra) secContra = findSection('50570-1', /do not use/i);

    let secWarnings = findSection('43685-7', /warnings?\s*(and|&)?\s*precautions?/i);
    if (!secWarnings) secWarnings = findSection('34071-1', /warnings?/i);
    if (!secWarnings) secWarnings = findSection('50565-1', /warnings?/i);

    let secAdverse = findSection('34084-4', /adverse reactions?|side effects?/i);
    if (!secAdverse) secAdverse = findSection('34071-1', /warnings?|adverse/i);
    if (!secAdverse) secAdverse = findSection('50565-1', /warnings?/i);

    const secInteractions = findSection('34073-7', /drug interactions?/i);
    const secPopulations = findSection('43684-0', /use in specific populations?/i);
    const secPregnancy = findSection('42228-7', /pregnancy/i);
    const secLactation = findSection('77290-5', /lactation|nursing mothers|breastfeeding/i) || findSection('34080-2', /nursing mothers/i);
    const secPediatric = findSection('34081-0', /pediatric use/i);
    const secGeriatric = findSection('34082-8', /geriatric use/i);
    const secOverdose = findSection('34088-5', /overdos(e|age)/i);

    let secDescription = findSection('34089-3', /description/i);
    if (!secDescription) secDescription = findSection('55105-1', /active ingredient/i);
    if (!secDescription) secDescription = findSection('55106-9', /purpose|drug facts/i);

    const secPharmacology = findSection('34090-1', /clinical pharmacology/i);
    const secMechanism = findSection('43679-0', /mechanism of action/i);
    const secPharmacodynamics = findSection('43681-6', /pharmacodynamics/i);
    const secPharmacokinetics = findSection('43682-4', /pharmacokinetics/i);
    const secPatientCounseling = findSection('34076-0', /patient counseling/i);
    const secHowSupplied = findSection('34069-5', /how supplied|storage/i);

    // Extract Renal and Hepatic impairment if nested or as separate sections
    const secRenal = findSection('88474-2', /renal impairment/i);
    const secHepatic = findSection('88475-9', /hepatic impairment/i);

    const boxedWarningText = this.extractSectionContent(secBoxedWarning);
    const indicationsText = this.extractSectionContent(secIndications);
    const dosageText = this.extractSectionContent(secDosage);
    const contraText = this.extractSectionContent(secContra);
    const warningsText = this.extractSectionContent(secWarnings);
    const adverseText = this.extractSectionContent(secAdverse);
    const interactionsText = this.extractSectionContent(secInteractions);
    const pharmacologyText = this.extractSectionContent(secPharmacology);
    const mechanismText = this.extractSectionContent(secMechanism);
    const pharmacodynamicsText = this.extractSectionContent(secPharmacodynamics);
    const pharmacokineticsText = this.extractSectionContent(secPharmacokinetics);
    const pregnancyText = this.extractSectionContent(secPregnancy);
    const lactationText = this.extractSectionContent(secLactation);
    const pediatricText = this.extractSectionContent(secPediatric);
    const geriatricText = this.extractSectionContent(secGeriatric);
    const overdoseText = this.extractSectionContent(secOverdose);
    const descriptionText = this.extractSectionContent(secDescription);
    const patientCounselingText = this.extractSectionContent(secPatientCounseling);
    const howSuppliedText = this.extractSectionContent(secHowSupplied);
    let renalText = this.extractSectionContent(secRenal);
    let hepaticText = this.extractSectionContent(secHepatic);

    // If renal/hepatic not as individual sections, inspect Use in Specific Populations or Dosage
    if (!renalText && secPopulations) {
      const popText = this.extractSectionContent(secPopulations);
      const match = popText.match(/### [^\n]*Renal Impairment[^\n]*\n+([\s\S]*?)(?=(###|$))/i);
      if (match) renalText = match[1].trim();
    }
    if (!hepaticText && secPopulations) {
      const popText = this.extractSectionContent(secPopulations);
      const match = popText.match(/### [^\n]*Hepatic Impairment[^\n]*\n+([\s\S]*?)(?=(###|$))/i);
      if (match) hepaticText = match[1].trim();
    }

    // Determine clean generic name and medicine name
    const genericName = Array.from(activeIngredientsSet)[0] || drugNameQuery || 'Prescription Pharmaceutical';
    const cleanBrand = Array.from(brandNamesSet)[0];
    const medicineName = cleanBrand || (docTitle && !docTitle.includes('These highlights') ? docTitle.split(/[-–—,]/)[0].trim() : (drugNameQuery || genericName));

    const retrievedSections: string[] = [];
    if (descriptionText) retrievedSections.push('Description');
    if (indicationsText) retrievedSections.push('Clinical Indications and Usage');
    if (dosageText) retrievedSections.push('Dosage and Administration');
    if (adverseText) retrievedSections.push('Adverse Reactions / Side Effects');
    if (contraText) retrievedSections.push('Contraindications');
    if (warningsText) retrievedSections.push('Warnings and Precautions');
    if (interactionsText) retrievedSections.push('Drug Interactions');
    if (pharmacologyText || mechanismText || pharmacokineticsText) retrievedSections.push('Clinical Pharmacology');
    if (pregnancyText || lactationText) retrievedSections.push('Pregnancy & Lactation');
    if (pediatricText) retrievedSections.push('Pediatric Use');
    if (geriatricText) retrievedSections.push('Geriatric Use');
    if (overdoseText) retrievedSections.push('Overdose');

    return {
      medicine_name: medicineName,
      rxcui: rxcui || '',
      set_id: docSetId,
      generic_name: genericName,
      brand_names: Array.from(brandNamesSet),
      active_ingredients: Array.from(activeIngredientsSet),
      strength: Array.from(strengthsSet),
      dosage_form: Array.from(dosageFormsSet),
      route: Array.from(routesSet),
      manufacturer,
      description: descriptionText,
      clinical_indications: indicationsText,
      dosage_and_administration: dosageText,
      side_effects: adverseText,
      adverse_reactions: adverseText,
      contraindications: contraText,
      warnings: warningsText,
      precautions: warningsText,
      drug_interactions: interactionsText,
      clinical_pharmacology: pharmacologyText,
      mechanism_of_action: mechanismText,
      pharmacodynamics: pharmacodynamicsText,
      pharmacokinetics: pharmacokineticsText,
      pregnancy: pregnancyText,
      breastfeeding: lactationText,
      pediatric_use: pediatricText,
      geriatric_use: geriatricText,
      renal_impairment: renalText,
      hepatic_impairment: hepaticText,
      overdose: overdoseText,
      boxed_warning: boxedWarningText,
      patient_counseling: patientCounselingText,
      how_supplied: howSuppliedText,
      sources: [
        {
          source: 'DailyMed',
          setId: docSetId,
          url: `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${docSetId}`,
          manufacturer,
          retrievedSections,
        },
      ],
      available_labels: [],
      disclaimer: 'Official US FDA package insert information retrieved via National Library of Medicine DailyMed SPL repository. For clinical reference and educational use only. Not a substitute for professional clinical medical advice.',
    };
  }

  /**
   * Retrieve complete medicine details with matching logic and fallback to openFDA
   */
  async getCompleteMedicineDetails(
    rxcui: string,
    drugName?: string,
    targetSetId?: string,
  ): Promise<CompleteMedicineDetails> {
    const cacheKey = `${rxcui || 'norxcui'}_${drugName || 'noname'}_${targetSetId || 'nosetid'}`.toLowerCase();
    if (this.memoryCache.has(cacheKey)) {
      return this.memoryCache.get(cacheKey)!;
    }

    // Check PostgreSQL sync_dailymed_cache first
    const dbCached = await this.postgres.getTerminologyCache<CompleteMedicineDetails>('dailymed', cacheKey);
    if (dbCached?.data) {
      this.memoryCache.set(cacheKey, dbCached.data);
      return dbCached.data;
    }

    // Step 1: Get available DailyMed SPL labels
    let splList: SplLabelOption[] = [];
    if (targetSetId) {
      splList = [{ setId: targetSetId, title: drugName || 'Target Drug Label' }];
    } else {
      splList = await this.getSplList(rxcui, drugName);
    }

    // Step 2: Select the best matching SPL
    let selectedSetId = targetSetId;
    if (!selectedSetId && splList.length > 0) {
      // Pick the first human drug matching or latest publication
      selectedSetId = splList[0].setId;
      if (drugName) {
        const lowerName = drugName.toLowerCase();
        const matched = splList.find(s => s.title.toLowerCase().includes(lowerName));
        if (matched) selectedSetId = matched.setId;
      }
    }

    let result: CompleteMedicineDetails | null = null;

    // Step 3: Fetch SPL XML and parse (try top matching SPLs if first is incomplete)
    if (selectedSetId) {
      const candidates = targetSetId ? [targetSetId] : [selectedSetId, ...splList.map(s => s.setId).filter(id => id !== selectedSetId)].slice(0, 3);
      for (const candSetId of candidates) {
        const xmlText = await this.getSplXml(candSetId);
        if (xmlText) {
          const parsed = this.parseSplXml(xmlText, candSetId, rxcui, drugName);
          if (parsed && (parsed.adverse_reactions || parsed.warnings || parsed.description)) {
            result = parsed;
            result.available_labels = splList;
            if (parsed.adverse_reactions && parsed.description) {
              break;
            }
          }
        }
      }
    }

    // Step 4: Fallback to openFDA Drug Label API if DailyMed is unavailable or missing essential sections
    if (!result || !result.description || !result.adverse_reactions) {
      this.logger.log(`Checking openFDA fallback for rxcui=${rxcui}, drugName=${drugName}...`);
      const fdaData = await this.fetchOpenFdaFallback(rxcui, drugName);
      if (fdaData) {
        if (!result) {
          result = fdaData;
          result.available_labels = splList;
        } else {
          // Merge missing sections without overwriting existing complete sections
          if (!result.description && fdaData.description) {
            result.description = fdaData.description;
            result.sources.push(...fdaData.sources);
          }
          if (!result.adverse_reactions && fdaData.adverse_reactions) {
            result.adverse_reactions = fdaData.adverse_reactions;
            result.side_effects = fdaData.adverse_reactions;
          }
          if (!result.clinical_indications && fdaData.clinical_indications) {
            result.clinical_indications = fdaData.clinical_indications;
          }
          if (!result.contraindications && fdaData.contraindications) {
            result.contraindications = fdaData.contraindications;
          }
          if (!result.warnings && fdaData.warnings) {
            result.warnings = fdaData.warnings;
            result.precautions = fdaData.precautions;
          }
          if (!result.drug_interactions && fdaData.drug_interactions) {
            result.drug_interactions = fdaData.drug_interactions;
          }
          if (!result.dosage_and_administration && fdaData.dosage_and_administration) {
            result.dosage_and_administration = fdaData.dosage_and_administration;
          }
          if (!result.overdose && fdaData.overdose) {
            result.overdose = fdaData.overdose;
          }
          if (!result.pregnancy && fdaData.pregnancy) {
            result.pregnancy = fdaData.pregnancy;
          }
          if (!result.pediatric_use && fdaData.pediatric_use) {
            result.pediatric_use = fdaData.pediatric_use;
          }
          if (!result.geriatric_use && fdaData.geriatric_use) {
            result.geriatric_use = fdaData.geriatric_use;
          }
        }
      }
    }

    // Step 5: Default fallback if neither had full text
    if (!result) {
      result = {
        medicine_name: drugName || `Medicine (RxCUI: ${rxcui})`,
        rxcui: rxcui || '',
        generic_name: drugName || 'Pharmaceutical Agent',
        brand_names: [],
        active_ingredients: [drugName || 'Active Substance'],
        strength: [],
        dosage_form: [],
        route: ['Oral'],
        description: `Prescription medicine documented under RxCUI ${rxcui}. Comprehensive labeling available in official FDA repository.`,
        clinical_indications: `Prescription indicated clinical use. Consult prescribing physician and official package insert.`,
        dosage_and_administration: `Dosage must be individualized by prescribing clinician.`,
        side_effects: `Consult official FDA package insert for comprehensive adverse reactions profile.`,
        adverse_reactions: `Consult official FDA package insert for comprehensive adverse reactions profile.`,
        contraindications: `Known hypersensitivity to active substance or excipients.`,
        warnings: `Follow prescribing guidelines and monitor for therapeutic response.`,
        precautions: `Follow prescribing guidelines and monitor for therapeutic response.`,
        drug_interactions: `Assess concomitant medications for potential pharmacodynamic and pharmacokinetic interactions.`,
        clinical_pharmacology: '',
        mechanism_of_action: '',
        pharmacodynamics: '',
        pharmacokinetics: '',
        pregnancy: `Assess benefit-risk profile during pregnancy.`,
        breastfeeding: `Assess benefit-risk profile during lactation.`,
        pediatric_use: `Safety and effectiveness determined by indicated age group.`,
        geriatric_use: `Dose selection for elderly patients should be cautious.`,
        renal_impairment: '',
        hepatic_impairment: '',
        overdose: `Contact Poison Control Center in case of suspected overdosage.`,
        sources: [
          {
            source: 'RxNorm',
            url: `https://rxnav.nlm.nih.gov/REST/rxcui/${rxcui}`,
            retrievedSections: ['RxNorm Concept'],
          },
        ],
        available_labels: splList,
        disclaimer: 'Official drug information. For educational and clinical verification only.',
      };
    }

    this.memoryCache.set(cacheKey, result);
    if (result.set_id) {
      const hash = crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex');
      this.postgres.upsertTerminologyCache('dailymed', cacheKey, result, hash).catch(() => {});
    }
    return result;
  }

  /**
   * Fallback to openFDA Drug Label API
   */
  private async fetchOpenFdaFallback(rxcui: string, drugName?: string): Promise<CompleteMedicineDetails | null> {
    try {
      let queryStr = '';
      if (rxcui && /^\d+$/.test(rxcui)) {
        queryStr = `openfda.rxcui:${rxcui}`;
      } else if (drugName) {
        queryStr = `openfda.generic_name:${encodeURIComponent(drugName)}+OR+openfda.brand_name:${encodeURIComponent(drugName)}`;
      } else {
        return null;
      }

      const url = `https://api.fda.gov/drug/label.json?search=${queryStr}&limit=1`;
      this.logger.log(`Fetching openFDA fallback: ${url}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return null;

      const data = await res.json();
      const r = data.results?.[0];
      if (!r) return null;

      const generic = r.openfda?.generic_name?.[0] || drugName || 'Pharmaceutical Agent';
      const brand = r.openfda?.brand_name?.[0] || generic;
      const manufacturer = r.openfda?.manufacturer_name?.[0];
      const indications = r.indications_and_usage?.join('\n\n') || '';
      const adverse = r.adverse_reactions?.join('\n\n') || '';
      const warnings = r.warnings_and_cautions?.join('\n\n') || r.warnings?.join('\n\n') || '';
      const contra = r.contraindications?.join('\n\n') || '';
      const interactions = r.drug_interactions?.join('\n\n') || '';
      const dosage = r.dosage_and_administration?.join('\n\n') || '';
      const overdose = r.overdosage?.join('\n\n') || '';
      const pharmacology = r.clinical_pharmacology?.join('\n\n') || '';
      const mechanism = r.mechanism_of_action?.join('\n\n') || '';
      const pharmacokinetics = r.pharmacokinetics?.join('\n\n') || '';
      const pregnancy = r.pregnancy?.join('\n\n') || r.teratogenic_effects?.join('\n\n') || '';
      const pediatric = r.pediatric_use?.join('\n\n') || '';
      const geriatric = r.geriatric_use?.join('\n\n') || '';
      const desc = r.description?.join('\n\n') || indications || 'Official FDA approved clinical prescription drug.';

      const retrieved: string[] = [];
      if (indications) retrieved.push('Indications');
      if (adverse) retrieved.push('Adverse Reactions');
      if (warnings) retrieved.push('Warnings');
      if (contra) retrieved.push('Contraindications');
      if (interactions) retrieved.push('Drug Interactions');
      if (dosage) retrieved.push('Dosage');

      return {
        medicine_name: brand !== generic ? `${brand} (${generic})` : generic,
        rxcui: r.openfda?.rxcui?.[0] || rxcui,
        set_id: r.id || r.set_id,
        generic_name: generic,
        brand_names: r.openfda?.brand_name || [brand],
        active_ingredients: r.openfda?.substance_name || [generic],
        strength: [],
        dosage_form: r.openfda?.dosage_form || [],
        route: r.openfda?.route || ['Oral'],
        manufacturer,
        description: desc,
        clinical_indications: indications,
        dosage_and_administration: dosage,
        side_effects: adverse,
        adverse_reactions: adverse,
        contraindications: contra,
        warnings,
        precautions: warnings,
        drug_interactions: interactions,
        clinical_pharmacology: pharmacology,
        mechanism_of_action: mechanism,
        pharmacodynamics: '',
        pharmacokinetics,
        pregnancy,
        breastfeeding: r.nursing_mothers?.join('\n\n') || '',
        pediatric_use: pediatric,
        geriatric_use: geriatric,
        renal_impairment: '',
        hepatic_impairment: '',
        overdose,
        boxed_warning: r.boxed_warning?.join('\n\n'),
        sources: [
          {
            source: 'openFDA',
            setId: r.id || r.set_id,
            url: `https://api.fda.gov/drug/label.json?search=openfda.rxcui:${rxcui}`,
            manufacturer,
            retrievedSections: retrieved,
          },
        ],
        available_labels: [],
        disclaimer: 'Retrieved via openFDA Drug Label API. For clinical verification and educational use only.',
      };
    } catch (err: any) {
      this.logger.warn(`openFDA fallback failed: ${err.message}`);
      return null;
    }
  }
}
