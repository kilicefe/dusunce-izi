import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { getStudentAttemptData } from '@/app/actions/studentExamActions';
import { StudentExamPortal } from './StudentExamPortal';

export const dynamic = 'force-dynamic';

export default async function TakeExamPage({ params }: { params: Promise<{ shortCode: string }> }) {
  const { shortCode } = await params;
  const token = (await cookies()).get('edu-attempt-' + shortCode)?.value;
  if (!token) redirect('/exam/' + encodeURIComponent(shortCode));
  const data = await getStudentAttemptData(shortCode);
  if (!data || data.exam.shortCode !== shortCode) redirect('/exam/' + encodeURIComponent(shortCode));
  return <StudentExamPortal key={data.id} initialAttempt={data} shortCode={shortCode} />;
}
