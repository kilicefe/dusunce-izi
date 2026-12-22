'use server';

import { parseRosterCsv } from '@/lib/rosterCsv';
import { z } from 'zod';
import prisma from '@/lib/prisma';
import { requireTeacher } from '@/lib/auth';
import { createAuditLog } from '@/lib/auditLogger';
import { Role } from '@prisma/client';
import { revalidatePath } from 'next/cache';

function revalidateRosterViews(classroomId: string) {
  revalidatePath('/dashboard');
  revalidatePath('/classrooms');
  revalidatePath(`/classrooms/${classroomId}`);
}

const studentSchema = z.object({
  classroomId: z.string().min(1, 'Sınıf seçilmelidir'),
  schoolNumber: z.string().trim().min(1, 'Okul numarası zorunludur'),
  firstName: z.string().trim().min(1, 'Ad zorunludur'),
  lastName: z.string().trim().min(1, 'Soyad zorunludur'),
});

export async function addStudentToRoster(data: z.infer<typeof studentSchema>) {
  const teacher = await requireTeacher();
  const validated = studentSchema.parse(data);

  // IDOR check: Verify classroom exists and teacher owns it
  const classroom = await prisma.classroom.findUnique({
    where: { id: validated.classroomId },
  });

  if (!classroom) throw new Error('NOT_FOUND: Sınıf bulunamadı');
  if (teacher.role !== Role.ADMIN && classroom.teacherId !== teacher.id) {
    throw new Error('FORBIDDEN: Bu sınıfa öğrenci ekleme yetkiniz yok');
  }

  // Duplicate check
  const existing = await prisma.studentRoster.findUnique({
    where: {
      classroomId_schoolNumber: {
        classroomId: validated.classroomId,
        schoolNumber: validated.schoolNumber,
      },
    },
  });

  if (existing) {
    throw new Error(`DUPLICATE: ${validated.schoolNumber} numaralı öğrenci bu sınıfta zaten kayıtlı`);
  }

  const student = await prisma.studentRoster.create({
    data: {
      classroomId: validated.classroomId,
      schoolNumber: validated.schoolNumber,
      firstName: validated.firstName,
      lastName: validated.lastName,
    },
  });

  await createAuditLog({
    actorId: teacher.id,
    action: 'ADD_STUDENT',
    entityType: 'ROSTER',
    entityId: student.id,
    details: { schoolNumber: student.schoolNumber, classroomId: student.classroomId },
  });

  revalidateRosterViews(validated.classroomId);

  return student;
}

export interface CSVRowPreview {
  rowIndex: number;
  schoolNumber: string;
  firstName: string;
  lastName: string;
  valid: boolean;
  error?: string;
}

export async function previewAndImportCSV(classroomId: string, csvContent: string, commit: boolean = false) {
  const teacher = await requireTeacher();

  const classroom = await prisma.classroom.findUnique({
    where: { id: classroomId },
  });

  if (!classroom) throw new Error('NOT_FOUND: Sınıf bulunamadı');
  if (teacher.role !== Role.ADMIN && classroom.teacherId !== teacher.id) {
    throw new Error('FORBIDDEN: Bu sınıfa öğrenci yükleme yetkiniz yok');
  }

  const lines = parseRosterCsv(csvContent);
  if (lines.length < 2) {
    throw new Error('INVALID_CSV: CSV dosyası başlık ve en az bir veri satırı içermelidir');
  }

  // Parse header
  const headers = lines[0].map(h => h.toLowerCase().replaceAll('ı', 'i').replace(/\s+/g, '_'));
  
  let numColIndex = headers.findIndex((h) => ['schoolnumber', 'okulno', 'okul_no', 'okul_numarasi', 'numara', 'no'].includes(h));
  let firstNameColIndex = headers.findIndex((h) => ['firstname', 'ad', 'isim'].includes(h));
  let lastNameColIndex = headers.findIndex((h) => ['lastname', 'soyad', 'soyisim'].includes(h));

  if (numColIndex === -1 || firstNameColIndex === -1 || lastNameColIndex === -1) {
    throw new Error('INVALID_CSV_HEADERS');
  }

  const existingRoster = await prisma.studentRoster.findMany({
    where: { classroomId },
    select: { schoolNumber: true },
  });
  const existingNumbers = new Set(existingRoster.map((s) => s.schoolNumber));
  const seenInCSV = new Set<string>();

  const rowsPreview: CSVRowPreview[] = [];
  const validRowsToInsert: { schoolNumber: string; firstName: string; lastName: string }[] = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i];
    const schoolNumber = cols[numColIndex] || '';
    const firstName = cols[firstNameColIndex] || '';
    const lastName = cols[lastNameColIndex] || '';

    if (cols.length !== headers.length || !schoolNumber || !firstName || !lastName) {
      rowsPreview.push({
        rowIndex: i,
        schoolNumber,
        firstName,
        lastName,
        valid: false,
        error: 'Sütun sayısı veya zorunlu alanlar hatalı',
      });
      continue;
    }

    if (existingNumbers.has(schoolNumber)) {
      rowsPreview.push({
        rowIndex: i,
        schoolNumber,
        firstName,
        lastName,
        valid: false,
        error: `Bu okul numarası (${schoolNumber}) veritabanında zaten mevcut`,
      });
      continue;
    }

    if (seenInCSV.has(schoolNumber)) {
      rowsPreview.push({
        rowIndex: i,
        schoolNumber,
        firstName,
        lastName,
        valid: false,
        error: `Bu okul numarası (${schoolNumber}) CSV içinde tekrarlanıyor`,
      });
      continue;
    }

    seenInCSV.add(schoolNumber);
    rowsPreview.push({
      rowIndex: i,
      schoolNumber,
      firstName,
      lastName,
      valid: true,
    });

    validRowsToInsert.push({ schoolNumber, firstName, lastName });
  }

  if (commit && validRowsToInsert.length > 0) {
    // Execute atomic import transaction
    await prisma.$transaction(
      validRowsToInsert.map((item) =>
        prisma.studentRoster.create({
          data: {
            classroomId,
            schoolNumber: item.schoolNumber,
            firstName: item.firstName,
            lastName: item.lastName,
          },
        })
      )
    );

    await createAuditLog({
      actorId: teacher.id,
      action: 'IMPORT_ROSTER_CSV',
      entityType: 'ROSTER',
      entityId: classroomId,
      details: { importedCount: validRowsToInsert.length },
    });

    revalidateRosterViews(classroomId);
  }

  return {
    totalRows: lines.length - 1,
    validCount: validRowsToInsert.length,
    invalidCount: rowsPreview.length - validRowsToInsert.length,
    rows: rowsPreview,
    committed: commit && validRowsToInsert.length > 0,
  };
}
