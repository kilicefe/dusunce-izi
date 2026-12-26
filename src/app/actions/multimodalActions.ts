'use server';

import { refreshProgress } from '@/lib/attemptProgress';
import { processTextJobs, usesTextReview } from '@/lib/databaseProcessingWorker';
import { TEXT_REVIEW_MODEL } from '@/lib/textReview';
import { z } from 'zod';
import { QualitativeAnalysisSchema } from '@/lib/zodSchemas';
import { createSignedMediaUrl } from '@/lib/mediaStorage';
import { randomUUID } from 'node:crypto';
import { AttemptStatus, JobType } from '@prisma/client';
import { revalidatePath } from 'next/cache';
import prisma from '@/lib/prisma';
import { requireTeacher } from '@/lib/auth';
import { createAuditLog } from '@/lib/auditLogger';
import { getItem, setItem } from '@/lib/db';
import { enqueueResponseProcessing, runProcessingJob } from '@/lib/processingPipeline';
import { enqueueDurableResponseProcessing } from '@/lib/durableProcessingQueue';

const isDbAvailable = () => !!process.env.DATABASE_URL;

const reviewableAttemptStatuses: AttemptStatus[] = [
  AttemptStatus.SUBMITTED,
  AttemptStatus.PROCESSING,
  AttemptStatus.OCR_PROCESSING,
  AttemptStatus.TRANSCRIPTION_PROCESSING,
  AttemptStatus.AI_ANALYZING,
  AttemptStatus.NEEDS_TEACHER_REVIEW,
  AttemptStatus.TEACHER_REVIEWED,
  AttemptStatus.FEEDBACK_READY,
  AttemptStatus.FAILED,
];

function revalidateReviewViews(examId: string) {
  revalidatePath('/dashboard/exams');
  revalidatePath(`/dashboard/exams/${examId}`);
  revalidatePath(`/dashboard/exams/${examId}/review`);
  revalidatePath(`/dashboard/exams/${examId}/analytics`);
}

// A POST from the review workspace can recover jobs left behind by a stopped
// function. Never accept response IDs or a teacher identity from the browser.
export async function refreshExamReviews(examId: string) {
  const teacher = await requireTeacher();
  z.string().min(1).parse(examId);
  if (isDbAvailable() && usesTextReview()) {
    const now = new Date();
    const pending = await prisma.responseProcessingJob.findMany({
      where: {
        OR: [
          { status: 'QUEUED', scheduledAt: { lte: now } },
          { status: 'RETRY_SCHEDULED', nextRetryAt: { lte: now } },
          { status: 'RUNNING', leaseExpiresAt: { lte: now } },
        ],
        studentResponse: {
          textResponse: { isNot: null }, imageResponses: { none: {} }, audioResponse: null,
          attempt: {
            examId, submittedAt: { not: null }, status: { in: reviewableAttemptStatuses },
            exam: { deletedAt: null, ...(teacher.role === 'ADMIN' ? {} : { teacherId: teacher.id }) },
          },
        },
      },
      orderBy: { createdAt: 'asc' }, take: 3, select: { studentResponseId: true },
    });
    await processTextJobs(pending.map(row => row.studentResponseId));
  }
  return getExamReviewList(examId);
}

export async function getExamReviewList(examId: string) {
  const teacher = await requireTeacher();

  if (isDbAvailable()) {
    const exam = await prisma.exam.findUnique({
      where: { id: examId },
    });

    if (!exam) throw new Error('NOT_FOUND: Sınav bulunamadı');
    if (teacher.role !== 'ADMIN' && exam.teacherId !== teacher.id) {
      throw new Error('FORBIDDEN: Bu sınavı inceleme yetkiniz yok');
    }

    const responses = await prisma.studentResponse.findMany({
      where: {
        attempt: {
          examId,
          status: { in: reviewableAttemptStatuses },
        },
      },
      include: {
        attempt: {
          include: {
            studentRoster: true,
          },
        },
        question: true,
        textResponse: true,
        imageResponses: true,
        audioResponse: true,
        ResponseProcessingJob: { orderBy: { createdAt: 'desc' }, take: 1, select: { status: true } },
        ocrResults: { orderBy: { processedAt: 'desc' }, take: 1 },
        transcriptions: { orderBy: { processedAt: 'desc' }, take: 1 },
        aiAnalyses: { orderBy: { createdAt: 'desc' }, take: 1 },
        teacherReviews: { orderBy: { reviewedAt: 'desc' }, take: 1 },
      },
      orderBy: { createdAt: 'desc' },
    });

    const sign = (ref: string) => createSignedMediaUrl(ref).catch(() => null);
    return Promise.all(responses.map(async ({ imageResponses, audioResponse, attempt, ...rest }) => ({
      ...rest, attempt: { studentRoster: attempt.studentRoster },
      images: await Promise.all(imageResponses.map(image => sign(image.storageUrl))),
      audio: audioResponse ? await sign(audioResponse.storageUrl) : undefined,
    })));
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL_DATABASE_CONFIG_MISSING: DATABASE_URL environment variable is required.');
    }

    // Return stored/mock reviews for non-production tests
    const aiAnalyses = getItem<any[]>('dusunceizi_ai_analyses') || [];
    const reviews = getItem<any[]>('dusunceizi_teacher_reviews') || [];

    return aiAnalyses.map((ai) => ({
      id: ai.studentResponseId || 'resp-mock-1',
      attempt: {
        studentRoster: {
          firstName: 'Örnek',
          lastName: 'Öğrenci',
          schoolNumber: '101',
        },
      },
      question: {
        title: 'Isı ve Sıcaklık İlişkisi',
        questionText: 'Isı alan maddelerde tanecik hareketi nasıl değişir?',
      },
      textResponse: { content: 'Isı alan maddenin sıcaklığı ve tanecik hızı artar.' },
      ocrResults: [],
      transcriptions: [],
      aiAnalyses: [ai],
      teacherReviews: reviews.filter((r) => r.studentResponseId === ai.studentResponseId),
    }));
  }
}

export async function submitTeacherReview(payload: {
  studentResponseId: string;
  aiAnalysisId: string;
  approved: boolean;
  editedJson?: any;
  feedbackText?: string;
  correctionReason?: string;
}) {
  const teacher = await requireTeacher();

  if (isDbAvailable()) {
    const decision = z.object({
      studentResponseId: z.string().min(1), aiAnalysisId: z.string().min(1),
      approved: z.boolean(), feedbackText: z.string().max(10000).optional(),
      correctionReason: z.string().max(2000).optional(),
      editedJson: z.object({ conceptualUnderstanding: z.object({
        overallLevel: z.object({ score: z.number().int().min(0).max(4) }),
      }) }).optional(),
    }).parse(payload);
    const { review, examId } = await prisma.$transaction(async tx => {
      const response = await tx.studentResponse.findUnique({
        where: { id: decision.studentResponseId },
        select: {
          attempt: { select: { submittedAt: true, status: true, exam: { select: { id: true, teacherId: true } } } },
          ResponseProcessingJob: { orderBy: { createdAt: 'desc' }, take: 1, select: { status: true } },
          aiAnalyses: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, analysisJson: true, modelName: true } },
        },
      });
      const analysis = response?.aiAnalyses[0];
      if (!response?.attempt.submittedAt || !reviewableAttemptStatuses.includes(response.attempt.status)
          || (teacher.role !== 'ADMIN' && response.attempt.exam.teacherId !== teacher.id)
          || (response.ResponseProcessingJob?.length && response.ResponseProcessingJob[0].status !== 'COMPLETED')
          || !analysis || analysis.id !== decision.aiAnalysisId) throw new Error('FORBIDDEN');
      if (analysis.modelName === TEXT_REVIEW_MODEL && !decision.editedJson) {
        throw new Error('TEACHER_SCORE_REQUIRED');
      }
      // Only the score is editable. Never trust client-supplied evidence or conclusions.
      const editedJson = decision.editedJson ? QualitativeAnalysisSchema.parse(analysis.analysisJson) : undefined;
      if (editedJson && decision.editedJson) {
        editedJson.conceptualUnderstanding.overallLevel.score = decision.editedJson.conceptualUnderstanding.overallLevel.score;
      }
      const changed = !!editedJson || !decision.approved;
      const review = await tx.teacherReview.create({
        data: {
          studentResponseId: decision.studentResponseId, aiAnalysisId: analysis.id, teacherId: teacher.id,
          status: changed ? 'APPROVED_WITH_CHANGES' : 'APPROVED',
          approved: true, editedJson, feedbackText: decision.feedbackText, correctionReason: decision.correctionReason,
        },
      });
      await refreshProgress(tx, decision.studentResponseId);
      return { review, examId: response.attempt.exam.id };
    });
    await createAuditLog({
      actorId: teacher.id,
      action: 'APPROVE_REVIEW',
      entityType: 'TEACHER_REVIEW',
      entityId: review.id,
      details: { approved: payload.approved },
    });

    revalidateReviewViews(examId);

    return review;
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL_DATABASE_CONFIG_MISSING: DATABASE_URL environment variable is required.');
    }

    const reviews = getItem<any[]>('dusunceizi_teacher_reviews') || [];
    const newReview = {
      id: `rev-${Date.now()}`,
      studentResponseId: payload.studentResponseId,
      aiAnalysisId: payload.aiAnalysisId,
      teacherId: teacher.id,
      status: payload.approved ? 'APPROVED' : 'APPROVED_WITH_CHANGES',
      approved: payload.approved,
      editedJson: payload.editedJson || null,
      feedbackText: payload.feedbackText || null,
      reviewedAt: new Date().toISOString(),
    };
    reviews.push(newReview);
    setItem('dusunceizi_teacher_reviews', reviews);

    return newReview;
  }
}

export async function reanalyzeStudentResponse(studentResponseId: string) {
  const teacher = await requireTeacher();

  if (isDbAvailable()) {
    const response = await prisma.studentResponse.findUnique({
      where: { id: studentResponseId },
      include: { attempt: { include: { exam: true } } },
    });
    if (!response) throw new Error('NOT_FOUND: Öğrenci yanıtı bulunamadı');
    if (teacher.role !== 'ADMIN' && response.attempt.exam.teacherId !== teacher.id) {
      throw new Error('FORBIDDEN: Bu yanıtı yeniden analiz etme yetkiniz yok');
    }

    if (!response.attempt.submittedAt || !reviewableAttemptStatuses.includes(response.attempt.status)) throw new Error('NOT_SUBMITTED');
    const job = await enqueueDurableResponseProcessing(studentResponseId, {
      idempotencyKey: `reanalyze-${studentResponseId}-${randomUUID()}`,
      jobType: JobType.REANALYSIS,
      priority: 2,
    });

    await createAuditLog({
      actorId: teacher.id,
      action: 'REANALYZE',
      entityType: 'STUDENT_RESPONSE',
      entityId: studentResponseId,
    });

    revalidateReviewViews(response.attempt.exam.id);

    return { success: true, jobId: job.id };
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL_DATABASE_CONFIG_MISSING: DATABASE_URL environment variable is required.');
    }
    const job = enqueueResponseProcessing(studentResponseId);
    await runProcessingJob(job.id);
    return { success: true };
  }
}
