import { createHmac, timingSafeEqual } from 'node:crypto';

export function studentCode(examId: string, studentId: string) {
  const key = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!key) throw new Error('AUTH_SECRET_REQUIRED');
  return createHmac('sha256', key)
    .update(JSON.stringify(['student-code-v1', examId, studentId]))
    .digest('hex').slice(0, 12).toUpperCase();
}

export function matchesStudentCode(examId: string, studentId: string, input: string) {
  const code = input.trim().toUpperCase();
  return /^[A-F0-9]{12}$/.test(code) &&
    timingSafeEqual(Buffer.from(studentCode(examId, studentId)), Buffer.from(code));
}
