import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { studentCode } from '../lib/studentAccess';
vi.mock('next/headers', () => ({ cookies: async () => ({ set: vi.fn() }) }));

const prismaMock = vi.hoisted(() => ({
  exam: {
    findFirst: vi.fn(),
  },
  examAttempt: {
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
}));
const revalidatePathMock = vi.hoisted(() => vi.fn());

vi.mock('../lib/prisma', () => ({ default: prismaMock }));
vi.mock('next/cache', () => ({ revalidatePath: revalidatePathMock }));

import { loginStudentForExam } from '../app/actions/studentExamActions';

describe('student exam login errors', () => {
  beforeEach(() => {
    process.env.DATABASE_URL = 'postgresql://test.invalid/database';
    vi.stubEnv('AUTH_SECRET', 'only-for-student-login-unit-tests');
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.DATABASE_URL;
  });

  it('returns a serializable validation error instead of throwing', async () => {
    await expect(loginStudentForExam('RYB5N9', '')).resolves.toEqual({
      ok: false,
      error: 'Okul numarası girilmelidir',
    });
    expect(prismaMock.exam.findFirst).not.toHaveBeenCalled();
  });

  it('returns a user-facing roster error instead of a redacted server-action error', async () => {
    prismaMock.exam.findFirst.mockResolvedValue({
      status: 'PUBLISHED',
      classroom: { roster: [] },
    });

    await expect(loginStudentForExam('RYB5N9', '990822')).resolves.toEqual({
      ok: false,
      error: 'Okul numarası veya kişisel kod hatalı.',
    });
    expect(prismaMock.examAttempt.findUnique).not.toHaveBeenCalled();
  });

  it('allows read-only feedback after closing only for students who submitted', async () => {
    prismaMock.exam.findFirst.mockResolvedValue({
      id: 'exam', shortCode: 'ABC123', status: 'CLOSED', showFeedbackAfterApproval: true,
      classroom: { roster: [{ id: 'student', schoolNumber: '253' }] },
    });
    const login = () => loginStudentForExam('ABC123', '253', studentCode('exam', 'student'));
    prismaMock.examAttempt.findUnique.mockResolvedValue(null);
    expect((await login()).ok).toBe(false);
    expect(prismaMock.examAttempt.create).not.toHaveBeenCalled();
    prismaMock.examAttempt.findUnique.mockResolvedValue({ id: 'done', submittedAt: new Date(), status: 'TEACHER_REVIEWED' });
    expect((await login()).ok).toBe(true);
    expect(prismaMock.examAttempt.update).toHaveBeenCalledTimes(1);
  });

  it('refreshes teacher views after a student starts an exam', async () => {
    prismaMock.exam.findFirst.mockResolvedValue({
      id: 'exam-1',
      status: 'PUBLISHED',
      shortCode: 'RYB5N9',
      title: 'Fen Sınavı',
      subject: 'Fen Bilimleri',
      classroom: {
        roster: [
          { id: 'student-1', schoolNumber: '253', firstName: 'Deniz', lastName: 'Örnek' },
        ],
      },
    });
    prismaMock.examAttempt.findUnique.mockResolvedValue(null);
    prismaMock.examAttempt.create.mockResolvedValue({ id: 'attempt-1' });

    await expect(loginStudentForExam('RYB5N9', '253')).resolves.toMatchObject({ ok: false });
    expect(prismaMock.examAttempt.create).not.toHaveBeenCalled();
    await expect(loginStudentForExam('RYB5N9', '253', studentCode('exam-1', 'student-1'))).resolves.toMatchObject({
      ok: true,
      studentName: 'Deniz Örnek',
    });

    expect(revalidatePathMock).toHaveBeenCalledWith('/dashboard/exams');
    expect(revalidatePathMock).toHaveBeenCalledWith('/dashboard/exams/exam-1/review');
  });
});
