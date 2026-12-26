import type { Prisma } from '@prisma/client';

export function aggregateProgress(rows: Array<{
  ResponseProcessingJob: { status: string }[];
  teacherReviews: { status: string }[];
}>) {
  const jobs = rows.map(row => row.ResponseProcessingJob[0]?.status);
  if (jobs.includes('FAILED')) return 'FAILED';
  if (jobs.some(status => status !== 'COMPLETED')) return 'PROCESSING';
  return rows.length && rows.every(row => ['APPROVED', 'APPROVED_WITH_CHANGES'].includes(row.teacherReviews[0]?.status))
    ? 'TEACHER_REVIEWED' : 'NEEDS_TEACHER_REVIEW';
}

export async function refreshProgress(tx: Prisma.TransactionClient, responseId: string) {
  const response = await tx.studentResponse.findUniqueOrThrow({
    where: { id: responseId }, select: { attemptId: true },
  });
  const id = response.attemptId;
  // Serialize decisions across questions before reading the latest committed sibling states.
  await tx.$queryRaw`SELECT id FROM "ExamAttempt" WHERE id = ${id} FOR UPDATE`;
  const rows = await tx.studentResponse.findMany({
    where: { attemptId: id },
    select: {
      ResponseProcessingJob: { orderBy: { createdAt: 'desc' }, take: 1, select: { status: true } },
      teacherReviews: { orderBy: { reviewedAt: 'desc' }, take: 1, select: { status: true } },
    },
  });
  await tx.examAttempt.updateMany({
    where: { id, submittedAt: { not: null }, status: { notIn: ['INVALIDATED', 'EXPIRED'] } },
    data: { status: aggregateProgress(rows) },
  });
}
