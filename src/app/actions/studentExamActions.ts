'use server';

import { cookies } from 'next/headers';
import { after } from 'next/server';
import { processTextJobs, usesTextReview } from '@/lib/databaseProcessingWorker';
import { matchesStudentCode } from '@/lib/studentAccess';
import { z } from 'zod';
import prisma from '@/lib/prisma';
import {
  getExams as getMemoryExams,
  getExamById as getMemoryExamById,
  getAttemptById as getMemoryAttempt,
  getStudentResponseById as getMemoryResponse,
  saveStudentResponse as saveMemoryResponse,
  getItem,
  setItem,
  STORAGE_KEYS,
} from '@/lib/db';
import { processAttemptResponses } from '@/lib/processingPipeline';
import { generateAttemptToken, hashAttemptToken } from '@/lib/attemptTokens';
import {
  createSignedStudentMediaUpload,
  createSignedMediaUrl,
  deleteStoredMedia,
  validateStoredStudentMedia,
} from '@/lib/mediaStorage';
import { ExamAttempt, AttemptStatus } from '@/types/database';
import { revalidatePath } from 'next/cache';

const isDbAvailable = () => !!process.env.DATABASE_URL;

function revalidateTeacherExamViews(examId: string) {
  revalidatePath('/dashboard/exams');
  revalidatePath(`/dashboard/exams/${examId}`);
  revalidatePath(`/dashboard/exams/${examId}/review`);
  revalidatePath(`/dashboard/exams/${examId}/analytics`);
}

const studentLoginSchema = z.object({
  shortCode: z.string().trim().min(1, 'Sınav kodu girilmelidir'),
  schoolNumber: z.string().trim().min(1, 'Okul numarası girilmelidir'),
});

async function sessionToken(shortCode: string) {
  const token = (await cookies()).get('edu-attempt-' + shortCode)?.value;
  if (!token) throw new Error('SESSION_EXPIRED');
  return token;
}

const studentMediaUploadSchema = z.object({
  shortCode: z.string().trim().min(1),
  attemptId: z.string().uuid(),
  questionId: z.string().uuid(),
  kind: z.enum(['image', 'audio']),
  mimeType: z.string().trim().min(1).max(128),
  fileSize: z.number().int().positive(),
});

async function getWritableStudentResponse(attemptToken: string, questionId: string, attemptId: string) {
  const attempt = await prisma.examAttempt.findUnique({
    where: { id: attemptId, attemptTokenHash: hashAttemptToken(attemptToken), exam: { status: 'PUBLISHED', deletedAt: null } },
  });
  if (!attempt) throw new Error('NOT_FOUND: Oturum bulunamadı');
  if (attempt.status !== 'IN_PROGRESS') throw new Error('ATTEMPT_NOT_WRITABLE');

  const question = await prisma.question.findFirst({
    where: { id: questionId, examId: attempt.examId, deletedAt: null },
    select: { id: true },
  });
  if (!question) throw new Error('QUESTION_NOT_IN_ATTEMPT');

  const response = await prisma.studentResponse.upsert({
    where: {
      attemptId_questionId: {
        attemptId: attempt.id,
        questionId,
      },
    },
    create: { attemptId: attempt.id, questionId },
    update: {},
  });
  return { attempt, response };
}

export async function createStudentMediaUploadTarget(
  payload: z.infer<typeof studentMediaUploadSchema>
) {
  const validation = studentMediaUploadSchema.safeParse(payload);
  if (!validation.success) {
    return { ok: false as const, error: 'Medya yükleme bilgileri geçersiz.' };
  }
  if (!isDbAvailable()) {
    return { ok: false as const, error: 'Güvenli medya depolaması kullanılamıyor.' };
  }

  try {
    const { attempt, response } = await getWritableStudentResponse(
      await sessionToken(validation.data.shortCode),
      validation.data.questionId, validation.data.attemptId
    );
    const target = await createSignedStudentMediaUpload({
      attemptId: attempt.id,
      studentResponseId: response.id,
      kind: validation.data.kind,
      mimeType: validation.data.mimeType,
      fileSize: validation.data.fileSize,
    });
    return { ok: true as const, target };
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code.includes('MEDIA_TOO_LARGE')) {
      return { ok: false as const, error: 'Dosya izin verilen boyut sınırını aşıyor.' };
    }
    if (code.includes('UNSUPPORTED_MEDIA_TYPE')) {
      return { ok: false as const, error: 'Bu dosya biçimi desteklenmiyor.' };
    }
    if (code.includes('ATTEMPT_NOT_WRITABLE')) {
      return { ok: false as const, error: 'Tamamlanmış bir sınavın yanıtları değiştirilemez.' };
    }
    console.error('Student media upload target creation failed', error);
    return { ok: false as const, error: 'Güvenli medya yüklemesi başlatılamadı.' };
  }
}

export async function loginStudentForExam(shortCode: string, schoolNumber: string, code = '') {
  const validation = studentLoginSchema.safeParse({ shortCode, schoolNumber });
  if (!validation.success) {
    return {
      ok: false as const,
      error: validation.error.issues[0]?.message || 'Giriş bilgileri geçersiz',
    };
  }
  const validated = validation.data;

  if (isDbAvailable()) {
    const exam = await prisma.exam.findFirst({
      where: {
        shortCode: { equals: validated.shortCode, mode: 'insensitive' },
      },
      include: {
        classroom: {
          include: {
            roster: true,
          },
        },
      },
    });

    if (!exam) {
      return { ok: false as const, error: 'Belirtilen koda sahip aktif sınav bulunamadı' };
    }

    if (exam.deletedAt || (exam.status !== 'PUBLISHED' && exam.status !== 'CLOSED')) {
      return { ok: false as const, error: 'Bu sınav henüz öğrenci erişimine açılmamıştır' };
    }

    const student = exam.classroom.roster.find(
      (s) => s.schoolNumber.trim().toLowerCase() === validated.schoolNumber.trim().toLowerCase()
    );

    if (!student || exam.teacherId !== exam.classroom.teacherId || !matchesStudentCode(exam.id, student.id, code)) {
      return {
        ok: false as const,
        error: 'Okul numarası veya kişisel kod hatalı.',
      };
    }

    let attempt = await prisma.examAttempt.findUnique({
      where: {
        examId_studentRosterId: {
          examId: exam.id,
          studentRosterId: student.id,
        },
      },
    });

    if (exam.status === 'CLOSED' && (!attempt?.submittedAt || !exam.showFeedbackAfterApproval)) {
      return { ok: false as const, error: 'Sınav kapandı. Yeni yanıt kabul edilmiyor.' };
    }
    if (attempt && (['EXPIRED', 'INVALIDATED'].includes(attempt.status) ||
        (!exam.allowResume && attempt.status === 'IN_PROGRESS'))) {
      return { ok: false as const, error: 'Bu oturuma tekrar giriş yapılamıyor.' };
    }
    const rawAttemptToken = generateAttemptToken();
    const attemptTokenHash = hashAttemptToken(rawAttemptToken);

    if (!attempt) {
      attempt = await prisma.examAttempt.create({
        data: {
          examId: exam.id,
          studentRosterId: student.id,
          attemptTokenHash,
          status: 'IN_PROGRESS',
        },
      });
    } else {
      attempt = await prisma.examAttempt.update({
        where: { id: attempt.id },
        data: { attemptTokenHash },
      });
    }

    (await cookies()).set('edu-attempt-' + exam.shortCode, rawAttemptToken, {
      httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax',
      path: '/exam/' + exam.shortCode, maxAge: 8 * 60 * 60,
    });
    revalidateTeacherExamViews(exam.id);

    return {
      ok: true as const,
      studentName: `${student.firstName} ${student.lastName}`,
      schoolNumber: student.schoolNumber,
      examTitle: exam.title,
      subject: exam.subject,
      shortCode: exam.shortCode,
    };
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL_DATABASE_CONFIG_MISSING: DATABASE_URL environment variable is required.');
    }

    const exams = getMemoryExams();
    const exam = exams.find((e) => e.shortCode?.toLowerCase() === validated.shortCode.toLowerCase());

    if (!exam) {
      return { ok: false as const, error: 'Belirtilen koda sahip aktif sınav bulunamadı' };
    }

    const mockAttemptId = `att-${exam.id}-${validated.schoolNumber}`;
    let attempt = getMemoryAttempt(mockAttemptId);
    if (!attempt) {
      attempt = {
        id: mockAttemptId,
        examId: exam.id,
        studentRosterId: `s-${validated.schoolNumber}`,
        attemptToken: mockAttemptId,
        status: AttemptStatus.IN_PROGRESS,
        startedAt: new Date().toISOString(),
        timeSpentSec: 0,
        lastActivityAt: new Date().toISOString(),
        currentQuestionIndex: 0,
        resumeAllowed: true,
        submissionVersion: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const attempts = getItem<ExamAttempt[]>(STORAGE_KEYS.ATTEMPTS) || [];
      attempts.push(attempt);
      setItem(STORAGE_KEYS.ATTEMPTS, attempts);
    }

    (await cookies()).set('edu-attempt-' + exam.shortCode, attempt.attemptToken, { httpOnly: true, path: '/exam/' + exam.shortCode });
    return {
      ok: true as const,
      studentName: `Öğrenci #${validated.schoolNumber}`,
      schoolNumber: validated.schoolNumber,
      examTitle: exam.title,
      subject: exam.subject,
      shortCode: exam.shortCode,
    };
  }
}

export async function getStudentAttemptData(shortCode: string) {
  const attemptToken = await sessionToken(shortCode);
  if (isDbAvailable()) {
    const attempt = await prisma.examAttempt.findUnique({
      where: { attemptTokenHash: hashAttemptToken(attemptToken), exam: { deletedAt: null, status: { in: ['PUBLISHED', 'CLOSED'] } } },
      select: {
        id: true, status: true, submittedAt: true,
        studentRoster: { select: { firstName: true, lastName: true, schoolNumber: true } },
        exam: {
          select: {
            title: true, subject: true, shortCode: true, status: true, showFeedbackAfterApproval: true,
            questions: {
              where: { deletedAt: null },
              orderBy: { questionOrder: 'asc' },
              select: { id: true, title: true, questionText: true },
            },
          },
        },
        responses: {
          select: {
            questionId: true,
            textResponse: { select: { content: true } },
            imageResponses: { orderBy: { orderIndex: 'asc' }, select: { storageUrl: true } },
            audioResponse: { select: { storageUrl: true, durationSeconds: true } },
            teacherReviews: {
              orderBy: { reviewedAt: 'desc' }, take: 1,
              select: { status: true, feedbackText: true },
            },
          },
        },
      },
    });
    if (!attempt || attempt.exam.shortCode !== shortCode || ['INVALIDATED', 'EXPIRED'].includes(attempt.status)) return null;
    const submitted = Boolean(attempt.submittedAt);
    return {
      id: attempt.id, status: attempt.status, submitted,
      exam: attempt.exam, studentRoster: attempt.studentRoster,
      responses: await Promise.all(
        attempt.responses.map(async (response) => ({
          questionId: response.questionId,
          textResponse: submitted ? null : response.textResponse,
          feedback: attempt.submittedAt && attempt.exam.showFeedbackAfterApproval &&
            ['APPROVED', 'APPROVED_WITH_CHANGES'].includes(response.teacherReviews[0]?.status)
              ? response.teacherReviews[0]?.feedbackText : null,
          imageResponses: submitted ? [] : await Promise.all(
            response.imageResponses.map(async (image) => ({
              ...image,
              signedUrl: await createSignedMediaUrl(image.storageUrl),
            }))
          ),
          audioResponse: !submitted && response.audioResponse
            ? {
                ...response.audioResponse,
                signedUrl: await createSignedMediaUrl(response.audioResponse.storageUrl),
              }
            : null,
        }))
      ),
    };
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL_DATABASE_CONFIG_MISSING: DATABASE_URL environment variable is required.');
    }

    const attempt = getMemoryAttempt(attemptToken);
    const exam = attempt ? getMemoryExamById(attempt.examId) : null;

    return {
      id: attempt?.id || attemptToken,
      status: attempt?.status || 'IN_PROGRESS',
      studentRoster: {
        firstName: 'Ahmet',
        lastName: 'Yılmaz',
        schoolNumber: '104',
      },
      exam: exam || {
        shortCode: '',
        title: 'Örnek Fen Bilimleri Sınavı',
        subject: 'Fen Bilimleri',
        questions: [],
      },
      responses: [],
    };
  }
}

export async function saveStudentResponse(payload: {
  shortCode: string;
  attemptId: string;
  questionId: string;
  typedText?: string;
  imageUrls?: string[];
  audioUrl?: string;
  audioDuration?: number;
}) {
  const attemptToken = await sessionToken(payload.shortCode);
  if (isDbAvailable()) {
    const { attempt, response } = await getWritableStudentResponse(
      attemptToken,
      payload.questionId, payload.attemptId
    );

    const [images, audio] = await Promise.all([
      prisma.imageResponse.findMany({ where: { studentResponseId: response.id } }),
      prisma.audioResponse.findUnique({ where: { studentResponseId: response.id } }),
    ]);
    const urls = payload.imageUrls;
    if (urls && (urls.length > 5 || new Set(urls).size !== urls.length)) throw new Error('INVALID_IMAGES');
    const validate = (storageReference: string, kind: 'image' | 'audio') =>
      validateStoredStudentMedia({ storageReference, kind, attemptId: attempt.id, studentResponseId: response.id });
    // Storage downloads stay outside the transaction. Only replace references after validation.
    const added: Array<Awaited<ReturnType<typeof validate>> & { orderIndex: number }> = [];
    for (const [orderIndex, url] of (urls ?? []).entries()) {
      if (!images.some(i => i.storageUrl === url)) {
        added.push({ ...await validate(url, 'image'), orderIndex });
      }
    }
    const clip = payload.audioUrl && payload.audioUrl !== audio?.storageUrl
      ? await validate(payload.audioUrl, 'audio') : null;
    const removed = images.filter(i => urls && !urls.includes(i.storageUrl)).map(i => i.storageUrl);
    if (audio && payload.audioUrl !== undefined && payload.audioUrl !== audio.storageUrl) removed.push(audio.storageUrl);

    await prisma.$transaction(async tx => {
      const writable = await tx.examAttempt.updateMany({
        where: { id: attempt.id, attemptTokenHash: hashAttemptToken(attemptToken),
          status: 'IN_PROGRESS', submittedAt: null, exam: { status: 'PUBLISHED', deletedAt: null } },
        data: { status: 'IN_PROGRESS' },
      });
      if (!writable.count) throw new Error('ATTEMPT_NOT_WRITABLE');
      const revision = await tx.studentResponse.updateMany({
        where: { id: response.id, updatedAt: response.updatedAt },
        data: { updatedAt: new Date() },
      });
      if (!revision.count) throw new Error('RESPONSE_CHANGED');
      const studentResponseId = response.id;
      if (payload.typedText !== undefined) {
        const text = { content: payload.typedText, charCount: payload.typedText.length };
        await tx.textResponse.upsert({ where: { studentResponseId }, create: { studentResponseId, ...text }, update: text });
      }
      if (urls) {
        await tx.imageResponse.deleteMany({ where: { studentResponseId, storageUrl: { in: removed } } });
        for (const image of images) {
          const orderIndex = urls.indexOf(image.storageUrl);
          if (orderIndex >= 0 && orderIndex !== image.orderIndex) {
            await tx.imageResponse.update({ where: { id: image.id }, data: { orderIndex } });
          }
        }
        for (const { storageReference, ...data } of added) {
          await tx.imageResponse.create({ data: { studentResponseId, storageUrl: storageReference, ...data } });
        }
      }
      if (clip) {
        const { storageReference, ...metadata } = clip;
        const data = { ...metadata, storageUrl: storageReference, durationSeconds: payload.audioDuration || 1 };
        await tx.audioResponse.upsert({ where: { studentResponseId }, create: { studentResponseId, ...data }, update: data });
      } else if (payload.audioUrl === '') {
        await tx.audioResponse.deleteMany({ where: { studentResponseId } });
      }
    });
    await Promise.allSettled(removed.map(deleteStoredMedia));
    revalidateTeacherExamViews(attempt.examId);
    return { success: true, responseId: response.id };
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL_DATABASE_CONFIG_MISSING: DATABASE_URL environment variable is required.');
    }

    const responseObj: any = {
      id: `resp-${payload.questionId}`,
      attemptId: attemptToken,
      questionId: payload.questionId,
      textResponse: payload.typedText ? { content: payload.typedText } : undefined,
      imageResponses: (payload.imageUrls || []).map((url) => ({ url })),
      audioResponse: payload.audioUrl ? { url: payload.audioUrl, durationSeconds: payload.audioDuration || 10 } : undefined,
    };

    saveMemoryResponse(responseObj);
    return { success: true, responseId: responseObj.id };
  }
}

export async function submitStudentExamAttempt(shortCode: string, attemptId: string) {
  const attemptToken = await sessionToken(shortCode);
  if (isDbAvailable()) {
    const attempt = await prisma.examAttempt.findUnique({
      where: { id: attemptId, attemptTokenHash: hashAttemptToken(attemptToken) },
      select: { id: true, examId: true, submittedAt: true },
    });
    if (!attempt) throw new Error('NOT_FOUND');
    if (attempt.submittedAt) return { success: true };

    const textIds = await prisma.$transaction(async (tx) => {
      const updated = await tx.examAttempt.updateMany({
        where: {
          id: attempt.id, attemptTokenHash: hashAttemptToken(attemptToken),
          status: 'IN_PROGRESS', submittedAt: null,
          exam: { status: 'PUBLISHED', deletedAt: null },
        },
        data: { status: 'SUBMITTED', submittedAt: new Date() },
      });
      if (!updated.count) throw new Error('ATTEMPT_NOT_WRITABLE');

      const responses = await tx.studentResponse.findMany({
        where: { attemptId: attempt.id, question: { deletedAt: null } },
        select: { id: true, textResponse: { select: { content: true } },
          audioResponse: { select: { id: true } }, _count: { select: { imageResponses: true } } },
      });
      const answered = responses.filter(r => r.textResponse?.content.trim() || r.audioResponse || r._count.imageResponses);
      if (!answered.length) throw new Error('EMPTY_ATTEMPT');
      await tx.studentResponse.deleteMany({
        where: { attemptId: attempt.id, id: { in: responses.filter(r => !answered.includes(r)).map(r => r.id) } },
      });
      for (const response of answered) {
        const idempotencyKey = `prepare-${response.id}-v1`;
        await tx.responseProcessingJob.upsert({
          where: { idempotencyKey },
          update: {},
          create: {
            studentResponseId: response.id,
            jobType: 'PREPARE_RESPONSE',
            idempotencyKey,
            priority: 1,
            processingVersion: '1.0.0',
          },
        });
      }
      return answered.filter(r => !r.audioResponse && !r._count.imageResponses).map(r => r.id);
    });

    if (usesTextReview() && textIds.length) {
      after(async () => {
        for (let i = 0; i < textIds.length; i += 3) {
          await processTextJobs(textIds.slice(i, i + 3));
        }
      });
    }
    revalidateTeacherExamViews(attempt.examId);

    return { success: true };
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL_DATABASE_CONFIG_MISSING: DATABASE_URL environment variable is required.');
    }

    const attempt = getMemoryAttempt(attemptToken);
    if (attempt) {
      attempt.status = AttemptStatus.SUBMITTED;
      const attempts = getItem<ExamAttempt[]>(STORAGE_KEYS.ATTEMPTS) || [];
      const idx = attempts.findIndex((a) => a.id === attempt.id);
      if (idx !== -1) {
        attempts[idx] = attempt;
        setItem(STORAGE_KEYS.ATTEMPTS, attempts);
      }
      try {
        await processAttemptResponses(attempt.id);
      } catch (err) {
        console.warn('Processing pipeline fallback completed:', err);
      }
    }

    return { success: true };
  }
}
