import { afterEach, expect, it, vi } from 'vitest';
import { parseRosterCsv } from '../lib/rosterCsv';
import { aggregateProgress } from '../lib/attemptProgress';
import { matchesStudentCode, studentCode } from '../lib/studentAccess';
import { analyzeQualitativeResponse, parseDrawing } from '../lib/aiProvider';
import { submitTeacherReview } from '../app/actions/multimodalActions';
import { exportExamCsvData, getExamAnalyticsData } from '../app/actions/analyticsActions';

const db = vi.hoisted(() => ({
  exam: { findUnique: vi.fn() },
  studentResponse: { findUnique: vi.fn() },
  teacherReview: { create: vi.fn() },
  $transaction: vi.fn(),
}));
const model = vi.hoisted(() => vi.fn());
vi.mock('@google/genai', () => ({ GoogleGenAI: class { models = { generateContent: model }; } }));
vi.mock('../lib/prisma', () => ({ default: db }));
vi.mock('../lib/auth', () => ({ requireTeacher: async () => ({ id: 'a', role: 'TEACHER' }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it('binds the student code to both exam and roster id', () => {
  vi.stubEnv('AUTH_SECRET', 'unit-test-only');
  const code = studentCode('e', 'alice');
  expect(matchesStudentCode('e', 'alice', code.toLowerCase())).toBe(true);
  expect(matchesStudentCode('e', 'bob', code)).toBe(false);
  expect(matchesStudentCode('other', 'alice', code)).toBe(false);
});

it.each([['b','latest'], ['a','other']])('blocks unrelated review writes %s / %s', async (teacherId, aiAnalysisId) => {
  vi.stubEnv('DATABASE_URL', 'mock');
  db.$transaction.mockImplementation(fn => fn(db));
  db.studentResponse.findUnique.mockResolvedValue({
    attempt: { submittedAt: new Date(), status: 'NEEDS_TEACHER_REVIEW', exam: { teacherId } },
    aiAnalyses: [{ id: 'latest' }],
  });
  await expect(submitTeacherReview({ studentResponseId: 'response', aiAnalysisId, approved: true }))
    .rejects.toThrow('FORBIDDEN');
  expect(db.teacherReview.create).not.toHaveBeenCalled();
});

it('keeps the failed question visible regardless of sibling completion', () => {
  const row = (status: string) => ({ ResponseProcessingJob: [{ status }], teacherReviews: [{ status: 'APPROVED_WITH_CHANGES' }] });
  expect(aggregateProgress([row('FAILED'), row('COMPLETED')])).toBe('FAILED');
  expect(aggregateProgress([row('COMPLETED'), row('RUNNING')])).toBe('PROCESSING');
  expect(aggregateProgress([row('COMPLETED'), row('COMPLETED')])).toBe('TEACHER_REVIEWED');
});

it('does not infer a scientific diagram from a blank page', () => {
  expect(parseDrawing(JSON.stringify({
    drawingPresent: false, scientificElements: ['unverified'], missingElements: [], incorrectElements: [],
    labelsUsed: false, arrowsUsed: false, graphUsed: false, tableUsed: false, symbolicUsed: false,
    modelUsed: false, consistency: 'CONSISTENT', confidence: 0.9, explanation: 'Boş',
  }))).toMatchObject({ drawingPresent: false, scientificElements: [], consistency: 'NOT_ASSESSABLE', confidence: 0 });
  expect(() => parseDrawing('{}')).toThrow();
});

it.each(['', '  ', '{}', 'malformed'])('rejects invalid production model output %j', async text => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('GEMINI_API_KEY', 'mock-only');
  model.mockResolvedValue({ text });
  await expect(analyzeQualitativeResponse({
    studentResponseId: 'r', questionPrompt: 'Neden?', targetedSkills: [],
    expectedConcepts: [], misconceptions: [], typedText: 'Örnek yanıt',
  })).rejects.toThrow();
  expect(model).toHaveBeenCalledOnce();
});

it('handles quoted delimiters, multiline cells and escaped quotes in roster CSV', () => {
  expect(parseRosterCsv('no;ad;soyad\r\n1;"Ada; Ece";"A""B"\n2;"C\nD";E')).toEqual([
    ['no','ad','soyad'], ['1','Ada; Ece','A"B'], ['2','C\nD','E'],
  ]);
  expect(() => parseRosterCsv('no,ad,soyad\n1,"a,b')).toThrow();
});

it('exports safe quoted fields and counts only scored, targeted observations including zero', async () => {
  vi.stubEnv('DATABASE_URL', 'mock');
  const responses = [0, 4, null, 4].map((score, i) => ({
    teacherReviews: [{ status: 'APPROVED_WITH_CHANGES', editedJson: {
      conceptualUnderstanding: { overallLevel: { score } },
      higherOrderThinking: { causalReasoning: { score, targeted: i !== 3 } },
    } }],
  }));
  db.exam.findUnique.mockResolvedValue({ teacherId: 'a', classroom: { roster: [{}] },
    attempts: [{ studentRoster: { schoolNumber: '=1+1', firstName: 'A,"B"', lastName: 'C' },
      submittedAt: new Date(), responses, status: 'SUBMITTED' }] });
  expect(await exportExamCsvData('e')).toContain(`"'=1+1","A,""B"" C"`);
  expect(await getExamAnalyticsData('e')).toMatchObject({
    submittedCount: 1, reviewedCount: 4, levelCounts: { 0: 1, 2: 0, 4: 2 },
    hotsAverage: { causalReasoning: '2.00', problemUnderstanding: '—' },
  });
});
