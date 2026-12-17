import {
  SKILL_CATEGORIES,
  SKILL_CATALOG,
  SKILL_TOPICS,
  ASSESSMENT_QUESTIONS,
} from '../data/assessmentCatalog/index.js';
import { validateQuestionBank } from '../services/questionBankValidator.service.js';

const report = validateQuestionBank({
  categories: SKILL_CATEGORIES,
  skills: SKILL_CATALOG,
  topics: SKILL_TOPICS,
  questions: ASSESSMENT_QUESTIONS,
  minCoreSkillQuestions: 30,
  minGeneralQuestions: 20,
});

console.log(
  JSON.stringify(
    {
      ok: report.ok,
      totalQuestions: report.totalQuestions,
      singleChoiceCount: report.singleChoiceCount,
      positionCounts: report.positionCounts,
      longestIsCorrectCount: report.longestIsCorrectCount,
      longestIsCorrectPercent: report.longestIsCorrectPercent,
      errors: report.errors,
    },
    null,
    2
  )
);

if (!report.ok) {
  process.exit(1);
}
