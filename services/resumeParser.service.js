import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import AppError from '../shared/errors/AppError.js';
import { normalizeResumePayload } from '../schemas/resume.schema.js';
import { makeIdSafe } from './parserHelpers.js';

const SECTION_PATTERNS = [
  { key: 'summary', re: /^(professional\s+summary|executive\s+summary|career\s+summary|experience\s+summary|summary|profile|objective|career\s+objective|about(\s+me)?)$/i },
  { key: 'experience', re: /^(work\s+experience|professional\s+experience|experience|employment(\s+history)?|career\s+history|work\s+history|internship\s+experience|internships?)$/i },
  { key: 'education', re: /^(education|educational\s+background|academic\s+background|academic\s+qualifications|qualifications|academics)$/i },
  { key: 'projects', re: /^(projects|key\s+projects|personal\s+projects|academic\s+projects|selected\s+projects|technical\s+projects)$/i },
  { key: 'skills', re: /^(skills|technical\s+skills|core\s+skills|core\s+competencies|competencies|technologies|tech\s+stack|technical\s+proficiencies|skills\s*&\s*tools)$/i },
  { key: 'certifications', re: /^(certifications?|licenses?\s*(&|and)\s*certifications?|certificates?)$/i },
  { key: 'achievements', re: /^(achievements?|awards?|honors?(\s*(&|and)\s*awards?)?|honors\s+and\s+awards|accomplishments?)$/i },
  { key: 'languages', re: /^(languages?|language\s+proficiency)$/i },
];

const DATE_RANGE_RE = /((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}|\d{1,2}\/\d{4}|\b(?:19|20)\d{2}\b)\s*(?:\s+to\s+|[-–—])\s*((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}|\d{1,2}\/\d{4}|\b(?:19|20)\d{2}\b|present|current|now|till\s+date|ongoing)/i;
const SINGLE_YEAR_RE = /\b(19|20)\d{2}\b/;

export function detectDocumentType(buffer, filename = '', mimetype = '') {
  if (!buffer || buffer.length < 4) return null;

  // PDF magic bytes: %PDF-
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'pdf';
  }

  // Legacy OLE Compound Binary (.doc): D0 CF 11 E0
  if (
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0
  ) {
    throw new AppError({
      statusCode: 415,
      code: 'LEGACY_DOC_UNSUPPORTED',
      message: 'Legacy .doc files are not supported. Please convert to .docx or .pdf and try again.',
      expose: true,
    });
  }

  // ZIP / OOXML magic bytes: PK\x03\x04 or PK\x05\x06
  const isZip =
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    ((buffer[2] === 0x03 && buffer[3] === 0x04) || (buffer[2] === 0x05 && buffer[3] === 0x06));

  if (isZip) {
    const lowerName = String(filename || '').toLowerCase();
    const lowerMime = String(mimetype || '').toLowerCase();
    if (
      lowerName.endsWith('.docx') ||
      lowerMime.includes('wordprocessingml') ||
      buffer.includes('word/document.xml')
    ) {
      return 'docx';
    }
  }

  return null;
}

function decodeBasicHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function htmlToStructuredLines(html) {
  const withBreaks = String(html || '')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/(?:p|h[1-6]|div|tr|blockquote|section)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  return decodeBasicHtmlEntities(withBreaks)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((l) => l.replace(/\s*\|\s*$/, '').trim())
    .filter(Boolean)
    .join('\n');
}

export async function extractTextFromBuffer(buffer, docType) {
  if (docType === 'pdf') {
    const parser = new PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      const cleaned = String(result?.text || '')
        .replace(/^\s*--\s*\d+\s+of\s+\d+\s*--\s*$/gm, '')
        .replace(/\u00A0/g, ' ')
        .replace(/\r\n/g, '\n')
        .trim();
      return {
        text: cleaned,
        pages: Number(result?.total) || 1,
      };
    } catch {
      throw new AppError({
        statusCode: 422,
        code: 'PDF_PARSE_FAILED',
        message: 'Could not read text from this PDF file. Please verify it is not corrupted or password-protected.',
        expose: true,
      });
    } finally {
      await parser.destroy().catch(() => {});
    }
  }

  if (docType === 'docx') {
    try {
      const htmlRes = await mammoth.convertToHtml({ buffer });
      const structured = htmlToStructuredLines(htmlRes?.value || '');
      if (structured && structured.length >= 15) {
        return {
          text: structured,
          pages: null,
        };
      }
      const rawRes = await mammoth.extractRawText({ buffer });
      const cleaned = String(rawRes?.value || '').replace(/\r\n/g, '\n').trim();
      return {
        text: cleaned,
        pages: null,
      };
    } catch {
      throw new AppError({
        statusCode: 422,
        code: 'DOCX_PARSE_FAILED',
        message: 'Could not read this DOCX file. Please verify it is a valid Word document.',
        expose: true,
      });
    }
  }

  throw new AppError({
    statusCode: 415,
    code: 'UNSUPPORTED_DOCUMENT',
    message: 'Only PDF and DOCX files are supported.',
    expose: true,
  });
}

function matchSectionHeading(line) {
  const cleaned = line
    .replace(/[:\-–—_]+$/g, '')
    .replace(/^#+\s*/, '')
    .trim();
  if (!cleaned || cleaned.length > 48) return null;
  for (const { key, re } of SECTION_PATTERNS) {
    if (re.test(cleaned)) return key;
  }
  return null;
}

function splitInlineSectionHeading(line, activeSection = null) {
  const colonIdx = line.indexOf(':');
  if (colonIdx <= 0 || colonIdx > 40) return null;
  const prefix = line.slice(0, colonIdx).replace(/^#+\s*/, '').trim();
  const rest = line.slice(colonIdx + 1).trim();
  if (!rest) return null;
  const key = matchSectionHeading(prefix);
  if (!key) return null;
  // Inside Skills, "Languages: TypeScript, React" is a skill category, not a separate Languages section.
  if (activeSection === 'skills' && key === 'languages') return null;
  return { key, rest };
}

function isBulletLine(line) {
  return /^(?:[•\-*▪◦‣●➢❖]\s+|o\s+)/.test(line);
}

function stripBullet(line) {
  return line.replace(/^(?:[•\-*▪◦‣●➢❖]\s+|o\s+)/, '').trim();
}

function parseDateRange(text) {
  const m = text.match(DATE_RANGE_RE);
  if (!m) return null;
  const startDate = m[1].trim();
  const rawEnd = m[2].trim();
  const current = /^(present|current|now|till\s+date|ongoing)$/i.test(rawEnd);
  return {
    startDate,
    endDate: current ? '' : rawEnd,
    current,
    matched: m[0],
  };
}

function extractBasicsFromHeaderLines(headerLines) {
  const joined = headerLines.join('\n');
  const emailMatch = joined.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const phoneMatch = joined.match(/(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4,5}/);
  const linkedinMatch = joined.match(/(?:https?:\/\/)?(?:www\.)?linkedin\.com\/in\/[^\s|•,]+/i);
  const githubMatch = joined.match(/(?:https?:\/\/)?(?:www\.)?github\.com\/[^\s|•,]+/i);

  const allUrls = joined.match(/https?:\/\/[^\s|•,]+/gi) || [];
  const website = allUrls.find(
    (u) => !/linkedin\.com/i.test(u) && !/github\.com/i.test(u)
  ) || '';

  const email = emailMatch ? emailMatch[0].trim() : '';
  const phone = phoneMatch && phoneMatch[0].replace(/\D/g, '').length >= 7 ? phoneMatch[0].trim() : '';
  const linkedin = linkedinMatch ? linkedinMatch[0].trim() : '';
  const github = githubMatch ? githubMatch[0].trim() : '';

  let fullName = '';
  let headline = '';
  let location = '';

  for (const line of headerLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Strip contact tokens if line 1 combines Name | Email | Phone
    const segments = trimmed.split(/\s*[|•·]\s*/).map((s) => s.trim()).filter(Boolean);
    if (!fullName) {
      const candidate = segments[0] || trimmed;
      const looksLikeContact =
        /@/.test(candidate) ||
        /https?:\/\//i.test(candidate) ||
        /^\+?\d[\d\s()-]{6,}$/.test(candidate);
      if (!looksLikeContact && candidate.length <= 80) {
        fullName = candidate;
        // Check remaining segments on line 1 for location
        for (const seg of segments.slice(1)) {
          if (
            !/@/.test(seg) &&
            !/https?:\/\//i.test(seg) &&
            !/linkedin|github/i.test(seg) &&
            !/^\+?\d[\d\s()-]{6,}$/.test(seg) &&
            seg.includes(',') &&
            !location
          ) {
            location = seg;
          }
        }
        continue;
      }
    }

    const lineHasContact =
      /@/.test(trimmed) ||
      /linkedin\.com|github\.com|https?:\/\//i.test(trimmed) ||
      (phone && trimmed.includes(phone));

    if (lineHasContact) {
      for (const seg of segments) {
        if (
          !/@/.test(seg) &&
          !/https?:\/\//i.test(seg) &&
          !/linkedin|github/i.test(seg) &&
          !/^\+?\d[\d\s()-]{6,}$/.test(seg) &&
          seg.length <= 60 &&
          !location
        ) {
          location = seg;
        }
      }
      continue;
    }

    if (!headline && trimmed.length <= 100) {
      headline = trimmed;
    } else if (!location && trimmed.includes(',') && trimmed.length <= 60) {
      location = trimmed;
    }
  }

  return {
    fullName,
    headline,
    email,
    phone,
    location,
    website,
    linkedin,
    github,
  };
}

function parseExperienceLines(lines) {
  const entries = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (isBulletLine(line)) {
      if (!current) {
        current = {
          id: makeIdSafe(),
          role: '',
          company: '',
          location: '',
          employmentType: '',
          startDate: '',
          endDate: '',
          current: false,
          summary: '',
          bullets: [],
        };
        entries.push(current);
      }
      current.bullets.push(stripBullet(line));
      continue;
    }

    const dateInfo = parseDateRange(line);
    const hasSeparator = /\s+[—–-]\s+|\s+\|\s+|\s+at\s+/i.test(line);
    const isLikelyHeader =
      Boolean(dateInfo) ||
      (hasSeparator && line.length <= 120) ||
      (!current && line.length <= 100);

    if (isLikelyHeader) {
      // Check if previous entry has only a header and this line is just the date/company subline
      if (current && !current.startDate && dateInfo && current.bullets.length === 0 && !current.company) {
        current.startDate = dateInfo.startDate;
        current.endDate = dateInfo.endDate;
        current.current = dateInfo.current;
        const remainder = line.replace(dateInfo.matched, '').replace(/[•|,–—-]+$/g, '').trim();
        if (remainder) {
          current.company = remainder;
        }
        continue;
      }

      let cleanHeader = line;
      if (dateInfo) {
        cleanHeader = cleanHeader.replace(dateInfo.matched, '').replace(/[•|,–—\s-]+$/g, '').trim();
      }

      // Split into role & company
      let role = cleanHeader;
      let company = '';
      let location = '';
      const pipeParts = cleanHeader
        .split(/\s+\|\s+|\s+[—–]\s+/)
        .map((p) => p.replace(/^[•|,–—\s-]+|[•|,–—\s-]+$/g, '').trim())
        .filter(Boolean);
      if (pipeParts.length >= 2) {
        role = pipeParts[0];
        company = pipeParts[1];
        if (pipeParts[2]) location = pipeParts[2];
      } else if (/\s+at\s+/i.test(cleanHeader)) {
        const [r, c] = cleanHeader.split(/\s+at\s+/i);
        role = (r || '').trim();
        company = (c || '').trim();
      }

      current = {
        id: makeIdSafe(),
        role,
        company,
        location,
        employmentType: '',
        startDate: dateInfo?.startDate || '',
        endDate: dateInfo?.endDate || '',
        current: Boolean(dateInfo?.current),
        summary: '',
        bullets: [],
      };
      entries.push(current);
    } else if (current) {
      if (current.bullets.length === 0 && !current.company && line.length <= 80 && !/[.!?]$/.test(line)) {
        current.company = line;
      } else {
        current.bullets.push(line);
      }
    }
  }

  return entries.filter((e) => e.role || e.company || e.bullets.length > 0);
}

function parseEducationLines(lines) {
  const entries = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (isBulletLine(line) && current) {
      current.highlights.push(stripBullet(line));
      continue;
    }

    const gradeMatch = line.match(/(?:CGPA|GPA|Grade|Percentage|Score)\s*[:\-]?\s*([0-9.]+\s*(?:\/\s*[0-9.]+|%|CGPA|GPA)?)|([0-9.]+\s*(?:CGPA|GPA|%))/i);
    const dateInfo = parseDateRange(line);
    const yearMatch = !dateInfo ? line.match(SINGLE_YEAR_RE) : null;

    const looksLikeDegree = /\b(b\.?tech|b\.?e\.?|b\.?sc|b\.?a\.?|m\.?tech|m\.?sc|m\.?s\.?|m\.?b\.?a|ph\.?d|bachelor|master|associate|diploma|high\s+school|intermediate|ssc|class\s+x)/i.test(line);

    if (!current || looksLikeDegree || (dateInfo && current.degree)) {
      let cleaned = line;
      if (dateInfo) cleaned = cleaned.replace(dateInfo.matched, '').trim();
      if (gradeMatch) cleaned = cleaned.replace(gradeMatch[0], '').trim();
      cleaned = cleaned.replace(/[•|–—,-]+$/g, '').trim();

      const parts = cleaned.split(/\s*[|—–]\s*|\s+at\s+/i).map((p) => p.trim()).filter(Boolean);
      current = {
        id: makeIdSafe(),
        degree: parts[0] || cleaned,
        fieldOfStudy: '',
        institution: parts[1] || '',
        location: '',
        startDate: dateInfo?.startDate || '',
        endDate: dateInfo?.endDate || (yearMatch ? yearMatch[0] : ''),
        gradeType: gradeMatch ? (/cgpa/i.test(gradeMatch[0]) ? 'CGPA' : /gpa/i.test(gradeMatch[0]) ? 'GPA' : 'Score') : '',
        gradeValue: gradeMatch ? (gradeMatch[1] || gradeMatch[2] || '').trim() : '',
        coursework: '',
        highlights: [],
      };
      entries.push(current);
    } else if (current) {
      if (gradeMatch && !current.gradeValue) {
        current.gradeValue = (gradeMatch[1] || gradeMatch[2] || '').trim();
      }
      if (dateInfo && !current.endDate) {
        current.startDate = dateInfo.startDate;
        current.endDate = dateInfo.endDate;
      } else if (yearMatch && !current.endDate) {
        current.endDate = yearMatch[0];
      }
      const instClean = line
        .replace(dateInfo?.matched || '', '')
        .replace(gradeMatch?.[0] || '', '')
        .replace(/^[•|–—,-]+|[•|–—,-]+$/g, '')
        .trim();
      if (instClean && !current.institution) {
        current.institution = instClean;
      } else if (/^coursework\s*:/i.test(line)) {
        current.coursework = line.replace(/^coursework\s*:/i, '').trim();
      }
    }
  }

  return entries.filter((e) => e.degree || e.institution);
}

function parseProjectLines(lines) {
  const entries = [];
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (isBulletLine(line)) {
      if (!current) {
        current = {
          id: makeIdSafe(),
          name: 'Project',
          role: '',
          url: '',
          repoUrl: '',
          startDate: '',
          endDate: '',
          techStack: [],
          description: '',
          bullets: [],
        };
        entries.push(current);
      }
      current.bullets.push(stripBullet(line));
      continue;
    }

    if (/^tech(\s+stack)?\s*:/i.test(line) && current) {
      const stack = line.replace(/^tech(\s+stack)?\s*:/i, '');
      current.techStack = stack.split(/,|•|\|/).map((s) => s.trim()).filter(Boolean);
      continue;
    }

    const urlMatch = line.match(/https?:\/\/[^\s|]+/i);
    if (urlMatch && current && line === urlMatch[0]) {
      current.url = urlMatch[0];
      continue;
    }

    const isHeader =
      !current ||
      (line.length <= 95 && !/[.!?]$/.test(line) && (current.description || current.bullets.length > 0));

    if (isHeader) {
      let cleanTitle = line;
      let url = '';
      if (urlMatch) {
        url = urlMatch[0];
        cleanTitle = cleanTitle.replace(url, '').replace(/[|•—–-]+$/g, '').trim();
      }
      current = {
        id: makeIdSafe(),
        name: cleanTitle,
        role: '',
        url,
        repoUrl: '',
        startDate: '',
        endDate: '',
        techStack: [],
        description: '',
        bullets: [],
      };
      entries.push(current);
    } else if (current) {
      current.description = current.description ? `${current.description} ${line}` : line;
    }
  }

  return entries.filter((p) => p.name || p.description || p.bullets.length > 0);
}

function parseSkillsLines(lines) {
  const groups = [];
  const ungrouped = [];

  for (const rawLine of lines) {
    const line = stripBullet(rawLine.trim());
    if (!line) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx > 0 && colonIdx < 40) {
      const category = line.slice(0, colonIdx).trim();
      const rest = line.slice(colonIdx + 1).trim();
      const items = rest.split(/,|•|\|/).map((s) => s.trim()).filter(Boolean);
      if (items.length > 0) {
        groups.push({ id: makeIdSafe(), category, items });
        continue;
      }
    }

    const items = line.split(/,|•|\|/).map((s) => s.trim()).filter(Boolean);
    ungrouped.push(...items);
  }

  if (ungrouped.length > 0) {
    groups.push({
      id: groups.length === 0 ? 'technical' : makeIdSafe(),
      category: groups.length === 0 ? 'Technical Skills' : 'Additional Skills',
      items: Array.from(new Set(ungrouped)),
    });
  }

  return groups;
}

function parseSimpleList(lines) {
  return lines
    .map((l) => stripBullet(l.trim()))
    .filter(Boolean);
}

/**
 * Deterministically parses extracted plain text from a PDF or DOCX resume into Resume Schema v2.
 */
export function parseResumeTextToV2(rawText, templateId = 'ats') {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  const lines = text.split('\n');

  const headerLines = [];
  const sections = {
    summary: [],
    experience: [],
    education: [],
    projects: [],
    skills: [],
    certifications: [],
    achievements: [],
    languages: [],
  };

  let activeSection = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const matched = matchSectionHeading(trimmed);
    if (matched) {
      activeSection = matched;
      continue;
    }
    const inlineMatched = splitInlineSectionHeading(trimmed, activeSection);
    if (inlineMatched) {
      activeSection = inlineMatched.key;
      sections[activeSection].push(inlineMatched.rest);
      continue;
    }
    if (!activeSection) {
      headerLines.push(trimmed);
    } else {
      sections[activeSection].push(line);
    }
  }

  const basics = extractBasicsFromHeaderLines(headerLines);
  const summaryContent = sections.summary.map((l) => l.trim()).filter(Boolean).join(' ');
  const experience = parseExperienceLines(sections.experience);
  const education = parseEducationLines(sections.education);
  const projects = parseProjectLines(sections.projects);
  const skills = parseSkillsLines(sections.skills);

  const certifications = parseSimpleList(sections.certifications).map((line) => {
    const idMatch = line.match(/\bID\s*[:#]\s*([A-Za-z0-9._-]+)/i);
    const cleanedLine = idMatch ? line.replace(idMatch[0], '').replace(/[•|–—,\s-]+$/g, '').trim() : line;
    const parts = cleanedLine.split(/\s+[—–-]\s+|\s+•\s+/).map((p) => p.trim()).filter(Boolean);
    return {
      id: makeIdSafe(),
      name: parts[0] || cleanedLine,
      issuer: parts[1] || '',
      issueDate: '',
      expiryDate: '',
      credentialId: idMatch ? idMatch[1].trim() : '',
      credentialUrl: '',
    };
  });

  const achievements = parseSimpleList(sections.achievements).map((line) => {
    const parts = line.split(/\s+[—–-]\s+/).map((p) => p.trim());
    return {
      id: makeIdSafe(),
      title: parts[0] || line,
      issuer: '',
      date: '',
      description: parts.slice(1).join(' — '),
    };
  });

  const languages = sections.languages
    .flatMap((l) => stripBullet(l.trim()).split(/,|•|\|/))
    .map((item) => item.trim())
    .filter(Boolean)
    .map((entry) => {
      const m = entry.match(/^(.+?)\s*\(([^)]+)\)$/);
      return {
        id: makeIdSafe(),
        language: m ? m[1].trim() : entry,
        proficiency: m ? m[2].trim() : '',
      };
    });

  // Fallback: if no standard sections were detected at all, place text into summary so nothing is lost
  const hasAnyStructuredSection =
    Boolean(summaryContent) ||
    experience.length > 0 ||
    education.length > 0 ||
    projects.length > 0 ||
    skills.length > 0 ||
    certifications.length > 0 ||
    achievements.length > 0 ||
    languages.length > 0;

  const fallbackSummary = !hasAnyStructuredSection ? text.slice(0, 3000) : summaryContent;

  const payload = normalizeResumePayload(
    {
      schemaVersion: 2,
      basics,
      summary: { content: fallbackSummary },
      experience,
      education,
      projects,
      skills: skills.length > 0 ? skills : undefined,
      certifications,
      achievements,
      languages,
      meta: {
        design: { templateId },
      },
    },
    templateId
  );

  const sectionsFound = Object.entries(sections)
    .filter(([, arr]) => arr.some((l) => l.trim().length > 0))
    .map(([key]) => key);

  return {
    payload,
    stats: {
      wordCount: text.split(/\s+/).filter(Boolean).length,
      sectionsFound,
      experienceCount: payload.experience.length,
      educationCount: payload.education.length,
      projectCount: payload.projects.length,
      skillCount: payload.skills.reduce((acc, g) => acc + g.items.length, 0),
    },
  };
}

export async function importResumeFromBuffer({ buffer, filename = '', mimetype = '', templateId = 'ats' }) {
  const docType = detectDocumentType(buffer, filename, mimetype);
  if (!docType) {
    throw new AppError({
      statusCode: 415,
      code: 'UNSUPPORTED_DOCUMENT',
      message: 'Please upload a valid .pdf or .docx resume file.',
      expose: true,
    });
  }

  const { text, pages } = await extractTextFromBuffer(buffer, docType);
  if (!text || text.length < 20) {
    throw new AppError({
      statusCode: 422,
      code: 'EMPTY_DOCUMENT_TEXT',
      message:
        'No selectable text was found in this file. Scanned or image-only PDFs are not supported; please upload a text-based PDF or DOCX.',
      expose: true,
    });
  }

  const parsed = parseResumeTextToV2(text, templateId);
  return {
    format: docType,
    pages,
    ...parsed,
  };
}
