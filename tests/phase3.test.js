import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectDocumentType,
  importResumeFromBuffer,
  parseResumeTextToV2,
} from '../services/resumeParser.service.js';
import { normalizeResumePayload } from '../schemas/resume.schema.js';
import {
  FREE_TEMPLATE_IDS,
  PREMIUM_TEMPLATE_IDS,
  TEMPLATE_CATALOG,
} from '../config/templates.js';
import { jsPDF } from '../../Resume_Pro_Frontend/node_modules/jspdf/dist/jspdf.es.min.js';
import { Document, Packer, Paragraph, TextRun } from '../../Resume_Pro_Frontend/node_modules/docx/dist/index.mjs';

test('parseResumeTextToV2 extracts structured Schema v2 resume sections from plain text', () => {
  const sampleText = `
Priya Nair
Senior Full-Stack Engineer
priya.nair@example.com | +91 98765 43210 | Bengaluru, India | linkedin.com/in/priyanair | github.com/priyanair

Professional Summary
Product-focused engineer with 6 years of experience building scalable distributed web platforms.

Work Experience
Senior Software Engineer — FinScale Technologies | Jan 2023 – Present
- Architected payment APIs handling 60k RPM with 99.98% uptime
- Reduced dashboard bundle size by 38%

Education
B.Tech in Computer Science | NIT Surathkal | 2016 – 2020 | CGPA: 8.9/10

Projects
PulseTrace APM | https://pulsetrace.dev
Tech: TypeScript, Node.js, PostgreSQL
- Built open-source distributed tracing collector

Skills
Languages: TypeScript, React, Node.js
Cloud: AWS, Docker

Certifications
AWS Certified Solutions Architect — Amazon Web Services

Achievements
Engineering Excellence Award — Led zero-downtime migration

Languages
English (Fluent), Hindi (Native)
  `.trim();

  const { payload, stats } = parseResumeTextToV2(sampleText, 'ats');
  assert.equal(payload.schemaVersion, 2);
  assert.equal(payload.basics.fullName, 'Priya Nair');
  assert.equal(payload.basics.headline, 'Senior Full-Stack Engineer');
  assert.equal(payload.basics.email, 'priya.nair@example.com');
  assert.match(payload.basics.linkedin, /linkedin\.com\/in\/priyanair/i);
  assert.match(payload.basics.github, /github\.com\/priyanair/i);
  assert.ok(payload.summary.content.includes('scalable distributed web platforms'));
  assert.equal(payload.experience.length, 1);
  assert.equal(payload.experience[0].role, 'Senior Software Engineer');
  assert.equal(payload.experience[0].company, 'FinScale Technologies');
  assert.equal(payload.experience[0].current, true);
  assert.equal(payload.experience[0].bullets.length, 2);
  assert.equal(payload.education.length, 1);
  assert.equal(payload.education[0].gradeValue, '8.9/10');
  assert.equal(payload.projects.length, 1);
  assert.deepEqual(payload.projects[0].techStack, ['TypeScript', 'Node.js', 'PostgreSQL']);
  assert.ok(stats.skillCount >= 5);
  assert.equal(payload.certifications.length, 1);
  assert.equal(payload.achievements.length, 1);
  assert.equal(payload.languages.length, 2);
});

test('detectDocumentType validates PDF/DOCX magic bytes and rejects legacy .doc or invalid buffers', () => {
  assert.equal(detectDocumentType(Buffer.from('%PDF-1.4\n...'), 'cv.pdf'), 'pdf');
  assert.equal(detectDocumentType(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]), 'cv.docx'), 'docx');
  assert.equal(detectDocumentType(Buffer.from('plain text'), 'cv.txt'), null);
  assert.throws(
    () => detectDocumentType(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00]), 'legacy.doc'),
    { code: 'LEGACY_DOC_UNSUPPORTED', statusCode: 415 }
  );
});

test('importResumeFromBuffer rejects scanned/empty-text PDFs cleanly with 422', async () => {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  // Empty page without any text
  const emptyPdf = Buffer.from(doc.output('arraybuffer'));
  await assert.rejects(
    () => importResumeFromBuffer({ buffer: emptyPdf, filename: 'scan.pdf' }),
    { code: 'EMPTY_DOCUMENT_TEXT', statusCode: 422 }
  );
});

test('importResumeFromBuffer parses real PDF and DOCX files into Schema v2', async () => {
  // Real PDF buffer
  const pdf = new jsPDF({ unit: 'mm', format: 'a4' });
  pdf.text('Aarav Mehta', 16, 20);
  pdf.text('aarav.mehta@example.com | +91 99887 76655', 16, 28);
  pdf.text('Summary', 16, 40);
  pdf.text('Backend engineer specializing in Node.js and PostgreSQL systems.', 16, 48);
  pdf.text('Skills', 16, 60);
  pdf.text('Node.js, PostgreSQL, Redis, Docker', 16, 68);
  const pdfBuffer = Buffer.from(pdf.output('arraybuffer'));

  const pdfImport = await importResumeFromBuffer({ buffer: pdfBuffer, filename: 'aarav.pdf' });
  assert.equal(pdfImport.format, 'pdf');
  assert.equal(pdfImport.payload.basics.email, 'aarav.mehta@example.com');
  assert.ok(pdfImport.stats.skillCount >= 4);

  // Real DOCX buffer
  const docx = new Document({
    sections: [
      {
        children: [
          new Paragraph({ children: [new TextRun('Neha Verma')] }),
          new Paragraph({ children: [new TextRun('neha.verma@example.com')] }),
          new Paragraph({ children: [new TextRun('Experience')] }),
          new Paragraph({ children: [new TextRun('Product Designer — Orbit Studio | 2021 – Present')] }),
          new Paragraph({ children: [new TextRun('- Redesigned onboarding increasing activation by 28%')] }),
        ],
      },
    ],
  });
  const docxBuffer = await Packer.toBuffer(docx);
  const docxImport = await importResumeFromBuffer({ buffer: docxBuffer, filename: 'neha.docx' });
  assert.equal(docxImport.format, 'docx');
  assert.equal(docxImport.payload.basics.fullName, 'Neha Verma');
  assert.equal(docxImport.payload.basics.email, 'neha.verma@example.com');
  assert.equal(docxImport.payload.experience.length, 1);
  assert.equal(docxImport.payload.experience[0].bullets.length, 1);
});

test('normalizeResumePayload preserves Phase 3 layout fields: pageSize LETTER, density, customSections, and sectionOrder', () => {
  const input = {
    schemaVersion: 2,
    basics: { fullName: 'Rohan Das', links: [{ id: 'l1', label: 'Portfolio', url: 'https://rohan.dev' }] },
    customSections: [
      {
        id: 'vol-1',
        title: 'Volunteering',
        layout: 'tags',
        items: [{ id: 'v1', title: 'Code Mentor', subtitle: 'NGO', date: '2024', description: 'Mentored 20 students', bullets: [] }],
      },
    ],
    meta: {
      sectionOrder: ['summary', 'experience', 'custom:vol-1', 'education'],
      hiddenSections: ['languages'],
      design: {
        templateId: 'luxury',
        pageSize: 'LETTER',
        density: 'compact',
        fontFamily: 'serif',
        fontSizePt: 11,
        lineHeight: 1.5,
      },
    },
  };

  const normalized = normalizeResumePayload(input);
  assert.equal(normalized.meta.design.pageSize, 'LETTER');
  assert.equal(normalized.meta.design.density, 'compact');
  assert.equal(normalized.meta.design.templateId, 'luxury');
  assert.deepEqual(normalized.meta.sectionOrder, ['summary', 'experience', 'custom:vol-1', 'education']);
  assert.deepEqual(normalized.meta.hiddenSections, ['languages']);
  assert.equal(normalized.customSections[0].layout, 'tags');
  assert.equal(normalized.basics.links.length, 1);
});

test('TEMPLATE_CATALOG exposes both free and premium template categories consistently', () => {
  const free = TEMPLATE_CATALOG.filter((t) => !t.premium).map((t) => t.id);
  const premium = TEMPLATE_CATALOG.filter((t) => t.premium).map((t) => t.id);
  assert.deepEqual(new Set(free), FREE_TEMPLATE_IDS);
  assert.deepEqual(new Set(premium), PREMIUM_TEMPLATE_IDS);
});
