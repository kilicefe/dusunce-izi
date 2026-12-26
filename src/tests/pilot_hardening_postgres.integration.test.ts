import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import prisma from '../lib/prisma';
import { hashAttemptToken } from '../lib/attemptTokens';
import {
  claimNextProcessingJob,
  drainProcessingQueue,
  completeProcessingJob,
  enqueueDurableResponseProcessing,
  failProcessingJob,
} from '../lib/durableProcessingQueue';

import { processDurableResponseJob } from '../lib/databaseProcessingWorker';
import { createStudentMediaUploadTarget, getStudentAttemptData, saveStudentResponse, submitStudentExamAttempt } from '../app/actions/studentExamActions';
import { submitTeacherReview, refreshExamReviews, reanalyzeStudentResponse } from '../app/actions/multimodalActions';
import { TEXT_REVIEW_MODEL } from '../lib/textReview';

const postResponse = vi.hoisted(() => vi.fn());
vi.mock('next/server', () => ({ after: postResponse }));

const session = vi.hoisted(() => ({ token: '', teacher: '' }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: session.token }) }) }));
vi.mock('../lib/auth', () => ({ requireTeacher: async () => ({ id: session.teacher, role: 'TEACHER' }) }));
vi.mock('../lib/auditLogger', () => ({ createAuditLog: vi.fn() }));
vi.mock('@supabase/supabase-js', () => {
  const blob = (path: string) => path.endsWith('.png')
    ? new Blob([new Uint8Array([137,80,78,71,13,10,26,10])], { type: 'image/png' })
    : new Blob([new Uint8Array([26,69,223,163])], { type: 'audio/webm' });
  const api = {
    createSignedUploadUrl: async () => ({ data: { signedUrl: 'https://example.test/upload' } }),
    createSignedUrl: async () => ({ data: { signedUrl: 'https://example.test/read' } }),
    download: async (path: string) => ({ data: blob(path) }),
    info: async (path: string) => ({ data: { contentType: blob(path).type, size: blob(path).size } }),
  };
  return { createClient: () => ({ storage: { from: () => api } }) };
});

// Claiming work is global. Never use a shared or remote queue for these tests.
const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;
const databaseAvailable = !!url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  && (url.pathname === '/dusunce_izi_test' || process.env.ISOLATED_QUEUE_TEST === 'true');

describe.runIf(databaseAvailable)('pilot hardening PostgreSQL integration', () => {
  const suffix = randomUUID();
  let teacherId: string | undefined;
  let classroomId: string | undefined;
  let examId: string | undefined;

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (examId) await prisma.exam.deleteMany({ where: { id: examId } });
    if (classroomId) await prisma.classroom.deleteMany({ where: { id: classroomId } });
    if (teacherId) await prisma.user.deleteMany({ where: { id: teacherId } });
  });

  it('stores only an attempt-token hash and durably claims/retries/completes a job', async () => {
    const teacher = await prisma.user.create({
      data: {
        email: `pilot-hardening-${suffix}@example.test`,
        name: 'Pilot Test Teacher',
      },
    });
    teacherId = teacher.id;
    const classroom = await prisma.classroom.create({
      data: {
        teacherId: teacher.id,
        name: `Pilot ${suffix}`,
        grade: '8',
        academicYear: '2026-2027',
      },
    });
    classroomId = classroom.id;
    const student = await prisma.studentRoster.create({
      data: {
        classroomId: classroom.id,
        schoolNumber: suffix,
        firstName: 'Pilot',
        lastName: 'Student',
      },
    });
    const exam = await prisma.exam.create({
      data: {
        teacherId: teacher.id,
        classroomId: classroom.id,
        title: 'Pilot Hardening Test',
        subject: 'Fen',
        status: 'PUBLISHED',
        shortCode: suffix.replace(/-/g, '').slice(0, 12),
      },
    });
    examId = exam.id;
    const question = await prisma.question.create({
      data: {
        examId: exam.id,
        questionOrder: 1,
        title: 'Soru',
        questionText: 'Neden?',
        allowedResponseModes: ['DIRECT_TEXT'],
        targetedSkills: ['causalReasoning'],
      },
    });
    const rawToken = generateTestToken(suffix);
    const attempt = await prisma.examAttempt.create({
      data: {
        examId: exam.id,
        studentRosterId: student.id,
        attemptTokenHash: hashAttemptToken(rawToken),
        status: 'IN_PROGRESS',
      },
    });
    expect(attempt.attemptTokenHash).toBe(hashAttemptToken(rawToken));
    expect(JSON.stringify(attempt)).not.toContain(rawToken);

    const response = await prisma.studentResponse.create({
      data: { attemptId: attempt.id, questionId: question.id },
    });
    const first = await enqueueDurableResponseProcessing(response.id, { priority: 10_000 });
    const duplicate = await enqueueDurableResponseProcessing(response.id, { priority: 10_000 });
    expect(duplicate.id).toBe(first.id);

    const workerOne = `worker-one-${suffix}`;
    const claimed = await claimNextProcessingJob(workerOne, 60);
    expect(claimed?.id).toBe(first.id);
    expect(claimed?.attemptCount).toBe(1);

    await failProcessingJob(claimed!, workerOne, new Error('transient'));
    const retryScheduled = await prisma.responseProcessingJob.findUniqueOrThrow({
      where: { id: first.id },
    });
    expect(retryScheduled.status).toBe('RETRY_SCHEDULED');
    await prisma.responseProcessingJob.update({
      where: { id: first.id },
      data: { nextRetryAt: new Date(Date.now() - 1_000) },
    });

    const workerTwo = `worker-two-${suffix}`;
    const retried = await claimNextProcessingJob(workerTwo, 60);
    expect(retried?.id).toBe(first.id);
    expect(retried?.attemptCount).toBe(2);
    await completeProcessingJob(first.id, workerTwo);

    const completed = await prisma.responseProcessingJob.findUniqueOrThrow({
      where: { id: first.id },
    });
    expect(completed.status).toBe('COMPLETED');
    expect(completed.workerId).toBeNull();
    expect(completed.leaseExpiresAt).toBeNull();
  }, 30_000);

  it('recovers a queued text submission only for its owner and makes reanalysis idempotent', async () => {
    vi.stubEnv('PILOT_TEXT_REVIEW', 'true');
    vi.stubEnv('GEMINI_API_KEY', undefined);
    session.token = randomUUID();
    const classroom = await prisma.classroom.create({ data: {
      name: 'Text review', grade: '8', academicYear: '2026-2027',
      teacher: { create: { email: 'text-' + suffix + '@example.test' } },
      roster: { create: { schoolNumber: '1707', firstName: 'Test', lastName: 'Demo' } },
    }, include: { roster: true } });
    const shortCode = randomUUID().slice(0, 8);
    try {
      const exam = await prisma.exam.create({ data: {
        teacherId: classroom.teacherId, classroomId: classroom.id, shortCode,
        title: 'Text', subject: 'Fen', status: 'PUBLISHED',
        questions: { create: { questionOrder: 1, title: 'Soru', questionText: 'Neden?',
          allowedResponseModes: ['DIRECT_TEXT'], targetedSkills: [],
          expectedConcepts: { create: { conceptName: 'Isı iletimi' } } } },
        attempts: { create: { studentRosterId: classroom.roster[0].id,
          attemptTokenHash: hashAttemptToken(session.token), status: 'IN_PROGRESS' } },
      }, include: { questions: true, attempts: true } });
      const attemptId = exam.attempts[0].id;
      await saveStudentResponse({ shortCode, attemptId, questionId: exam.questions[0].id, typedText: 'Isı iletimi gerçekleşir.' });
      await submitStudentExamAttempt(shortCode, attemptId);
      expect(postResponse).toHaveBeenCalledTimes(1);
      session.teacher = randomUUID();
      await expect(refreshExamReviews(exam.id)).rejects.toThrow('FORBIDDEN');
      const where = { studentResponse: { attemptId } };
      expect((await prisma.responseProcessingJob.findFirstOrThrow({ where })).attemptCount).toBe(0);
      session.teacher = classroom.teacherId;
      const [row] = await refreshExamReviews(exam.id);
      expect(row).toMatchObject({ ResponseProcessingJob: [{ status: 'COMPLETED' }] });
      expect(row.aiAnalyses[0].modelName).toBe(TEXT_REVIEW_MODEL);
      expect(row.teacherReviews[0].approved).toBe(false);
      await postResponse.mock.calls[0][0]();
      expect(await prisma.aIAnalysis.count({ where })).toBe(1);
      const decision = { studentResponseId: row.id, aiAnalysisId: row.aiAnalyses[0].id, approved: true };
      await expect(submitTeacherReview(decision)).rejects.toThrow('TEACHER_SCORE_REQUIRED');
      await submitTeacherReview({ ...decision, editedJson: { conceptualUnderstanding: { overallLevel: { score: 3 } } } });
      await reanalyzeStudentResponse(row.id);
      await Promise.all([refreshExamReviews(exam.id), refreshExamReviews(exam.id)]);
      expect(await prisma.aIAnalysis.count({ where })).toBe(2);
      expect((await prisma.examAttempt.findUniqueOrThrow({ where: { id: attemptId } })).status).toBe('NEEDS_TEACHER_REVIEW');
    } finally {
      vi.unstubAllEnvs();
      await prisma.exam.deleteMany({ where: { teacherId: classroom.teacherId } });
      await prisma.user.delete({ where: { id: classroom.teacherId } });
    }
  }, 30_000);

  it('persists private photo/audio, processes both questions and releases only teacher-approved feedback', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://example.test');
    vi.stubEnv('SUPABASE_SECRET_KEY', 'test-only');
    session.token = randomUUID();
    const classroom = await prisma.classroom.create({ data: {
      name: 'Media', grade: '8', academicYear: '2026-2027',
      teacher: { create: { email: suffix + '@example.test', name: 'Media QA' } },
      roster: { create: { schoolNumber: '707', firstName: 'Test', lastName: 'Demo' } },
    }, include: { roster: true } });
    const { teacherId, id: classroomId } = classroom;
    const shortCode = randomUUID().slice(0, 8);
    try {
      const exam = await prisma.exam.create({ data: {
        teacherId, classroomId, shortCode, title: 'Media', subject: 'Fen', status: 'PUBLISHED',
        questions: { create: [1, 2].map(questionOrder => ({
          questionOrder, title: 'Soru', questionText: 'Neden?', teacherRubric: 'PRIVATE-RUBRIC',
          allowedResponseModes: ['HANDWRITTEN_IMAGE', 'AUDIO_EXPLANATION'], targetedSkills: ['causalReasoning'],
        })) },
        attempts: { create: { studentRosterId: classroom.roster[0].id, attemptTokenHash: hashAttemptToken(session.token), status: 'IN_PROGRESS' } },
      }, include: { attempts: true, questions: true } });
      const attemptId = exam.attempts[0].id;
      const first = { shortCode, attemptId, questionId: exam.questions[0].id };
      const second = { ...first, questionId: exam.questions[1].id };
      const image = await createStudentMediaUploadTarget({ ...first, kind: 'image', mimeType: 'image/png', fileSize: 8 });
      const audio = await createStudentMediaUploadTarget({ ...second, kind: 'audio', mimeType: 'audio/webm', fileSize: 4 });
      if (!image.ok || !audio.ok) throw new Error('Expected signed media targets');
      await expect(saveStudentResponse({ ...second, imageUrls: [image.target.storageReference] })).rejects.toThrow();
      await saveStudentResponse({ ...first, imageUrls: [image.target.storageReference] });
      await saveStudentResponse({ ...second, audioUrl: audio.target.storageReference, audioDuration: 4 });
      const saved = JSON.stringify(await getStudentAttemptData(shortCode));
      expect(saved).not.toContain('PRIVATE-RUBRIC');
      expect(saved).toContain('https://example.test/read');
      expect(saved).not.toContain(session.token);
      await submitStudentExamAttempt(shortCode, attemptId);
      await expect(saveStudentResponse({ ...first, typedText: 'Late' })).rejects.toThrow();
      const status = async () => (await prisma.examAttempt.findUniqueOrThrow({ where: { id: attemptId } })).status;
      for (const expected of ['PROCESSING', 'NEEDS_TEACHER_REVIEW']) {
        const result = await drainProcessingQueue({ workerId: suffix, handler: processDurableResponseJob });
        expect(result).toEqual({ claimed: 1, failed: 0, completed: 1 });
        expect(await status()).toBe(expected);
      }
      const snapshots = await prisma.multimodalResponseSnapshot.findMany({ where: { attemptId } });
      expect(snapshots.some(row => row.ocrText)).toBe(true);
      expect(snapshots.some(row => row.transcriptText)).toBe(true);
      const analyses = await prisma.aIAnalysis.findMany({ where: { studentResponse: { attemptId } } });
      expect(analyses).toHaveLength(2);
      for (const [index, analysis] of analyses.entries()) {
        const payload = { studentResponseId: analysis.studentResponseId, aiAnalysisId: analysis.id,
          approved: true, feedbackText: 'İyi açıklama', editedJson: { conceptualUnderstanding: { overallLevel: { score: 4 } } } };
        session.teacher = randomUUID();
        await expect(submitTeacherReview(payload)).rejects.toThrow('FORBIDDEN');
        session.teacher = teacherId;
        await submitTeacherReview(payload);
        expect(await status()).toBe(index ? 'TEACHER_REVIEWED' : 'NEEDS_TEACHER_REVIEW');
      }
      await submitStudentExamAttempt(shortCode, attemptId);
      expect(await status()).toBe('TEACHER_REVIEWED');
      expect(JSON.stringify(await getStudentAttemptData(shortCode))).toContain('İyi açıklama');
    } finally {
      await prisma.exam.deleteMany({ where: { teacherId } });
      await prisma.user.delete({ where: { id: teacherId } });
    }
  }, 30_000);
});

function generateTestToken(suffix: string): string {
  return `pilot-token-${suffix}`;
}
