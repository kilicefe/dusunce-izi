import { test, expect } from '@playwright/test';

test.describe('Sprint 6.1 Teacher Classroom & Roster E2E Flow', () => {
  test('Protected teacher routes redirect signed-out users to sign-in', async ({ page }) => {
    await page.goto('/classrooms');
    await page.waitForURL('/sign-in');
    await expect(page.getByRole('heading', { name: 'EduAnalytics360' })).toBeVisible();
  });

  test('Complete Teacher Workflow: Sign-in -> Create Classroom -> Add Student', async ({ page }) => {
    await page.goto('/sign-in');
    await expect(page.getByRole('heading', { name: 'EduAnalytics360' })).toBeVisible();

    await page.getByLabel('E-posta').fill('ogretmen@dusunceizi.edu.tr');
    await page.getByLabel('Test parolası').fill(process.env.E2E_TEST_PASSWORD || 'pilot-e2e-password');
    await page.getByRole('button', { name: 'Test oturumu aç' }).click();

    await page.waitForURL('/dashboard');
    await expect(page.locator('h1')).toContainText('Hoş Geldiniz');
    await expect(page.getByRole('navigation', { name: 'Ana menü' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'EduAnalytics360 ana sayfa' })).toBeVisible();

    await page.getByText('Yeni Sınıf Ekle').click();
    await page.waitForURL('/classrooms/new');
    await expect(page.getByRole('navigation', { name: 'Ana menü' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sınıflarım ve Öğrenciler' })).toHaveAttribute('aria-current', 'page');

    await page.fill('input[placeholder*="8-A"]', 'E2E Test Sınıfı 8-C');
    await page.getByRole('button', { name: 'Sınıfı Oluştur' }).click();

    await page.waitForURL(/\/classrooms\/.+/);
    await expect(page.locator('h1')).toContainText('E2E Test Sınıfı 8-C');

    await page.fill('input[placeholder*="101"]', '999');
    await page.fill('input[placeholder*="Öğrenci Adı"]', 'E2E');
    await page.fill('input[placeholder*="Öğrenci Soyadı"]', 'TestOgrenci');
    await page.getByRole('button', { name: 'Öğrenciyi Kaydet' }).click();

    await expect(page.locator('table')).toContainText('999');
    await expect(page.locator('table')).toContainText('E2E');
    await expect(page.getByRole('heading', { name: 'Sınıf Listesi' })).toBeVisible();

    await page.getByRole('link', { name: 'EduAnalytics360 ana sayfa' }).click();
    await page.waitForURL('/dashboard');
    await expect(page.getByText('E2E Test Sınıfı 8-C')).toBeVisible();
  });

  test('Teacher navigation stays compact and usable on mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/sign-in');
    await page.getByLabel('E-posta').fill('ogretmen@dusunceizi.edu.tr');
    await page.getByLabel('Test parolası').fill(process.env.E2E_TEST_PASSWORD || 'pilot-e2e-password');
    await page.getByRole('button', { name: 'Test oturumu aç' }).click();
    await page.waitForURL('/dashboard');

    const navigation = page.getByRole('navigation', { name: 'Ana menü' });
    await expect(navigation.getByRole('link', { name: 'Ana Sayfa' })).toBeVisible();
    await expect(navigation.getByRole('link', { name: 'Sınıflar' })).toBeVisible();
    await expect(navigation.getByRole('link', { name: 'Sınavlar' })).toBeVisible();

    await navigation.getByRole('link', { name: 'Sınıflar' }).click();
    await page.waitForURL('/classrooms');
    await expect(page.getByRole('link', { name: 'EduAnalytics360 ana sayfa' })).toBeVisible();
  });
});

test('EduAnalytics360 · two questions survive reload, submission and teacher review navigation', async ({ page, browser }) => {
  test.setTimeout(120000);
  const name = 'QA-' + Date.now();
  await page.goto('/sign-in');
  await page.getByLabel('E-posta').fill('ogretmen@dusunceizi.edu.tr');
  await page.getByLabel('Test parolası').fill(process.env.E2E_TEST_PASSWORD || 'pilot-e2e-password');
  await page.getByRole('button', { name: 'Test oturumu aç' }).click();
  await page.getByText('Yeni Sınıf Ekle').click();
  await page.fill('input[placeholder*="8-A"]', name);
  await page.getByRole('button', { name: 'Sınıfı Oluştur' }).click();
  await page.fill('input[placeholder*="101"]', '912');
  await page.fill('input[placeholder*="Öğrenci Adı"]', 'Test');
  await page.fill('input[placeholder*="Öğrenci Soyadı"]', 'Demo');
  await page.getByRole('button', { name: 'Öğrenciyi Kaydet' }).click();
  await expect(page.locator('table')).toContainText('912');
  const id = page.url().split('/').pop()!;
  await page.goto('/dashboard/exams');
  await page.getByRole('button', { name: 'Yeni Sınav Tanımla' }).click();
  await page.getByPlaceholder(/1. Dönem/).fill(name);
  await page.getByLabel('Hedef sınıf').selectOption(id);
  await expect(page.getByLabel('Soru metni')).toHaveValue('');
  await page.getByLabel('Soru metni').fill('Nasıl?');
  await page.getByLabel('Öğretmen notları').fill('PRIVATE-RUBRIC-123');
  await page.getByRole('button', { name: /Soru Ekle/ }).click();
  await page.getByLabel('Soru metni').nth(1).fill('Neden?');
  await page.getByRole('button', { name: 'Sınavı Kaydet' }).click();
  const card = page.getByRole('heading', { name, exact: true }).locator('../../..');
  await card.getByRole('button', { name: 'Yayınla' }).click();
  await expect(card.getByRole('button', { name: 'Kapat' })).toBeVisible();
  await card.getByRole('link', { name: 'Yönet', exact: true }).click();
  await page.getByText('Kişisel öğrenci kodları').click();
  const code = await page.locator('details code').innerText();
  const student = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await student.goto(await page.locator('a[href^="/exam/"]').evaluate((a: HTMLAnchorElement) => a.href));
  await student.getByPlaceholder('ör. 104').fill('912');
  await student.getByLabel(/Kişisel öğrenci kodu/).fill(code);
  await student.getByRole('button', { name: 'Sınava Başla' }).click();
  const answer = student.getByRole('textbox');
  await student.waitForURL(/\/take$/);
  await answer.fill('Birinci yanıt');
  await expect(student.getByText(/Kaydedilmemiş yanıtlarınız/)).toBeVisible();
  await student.reload();
  await expect(answer).toHaveValue('Birinci yanıt');
  expect(await student.content()).not.toContain('PRIVATE-RUBRIC-123');
  await student.getByRole('button', { name: /Soru 2/ }).click();
  await answer.fill('İkinci yanıt');
  student.once('dialog', dialog => dialog.accept());
  await student.getByRole('button', { name: /Tamamla ve Gönder/ }).click();
  await expect(student.getByRole('heading', { name: /Başarıyla Tamamlandı/ })).toBeVisible({ timeout: 15000 });
  await student.reload();
  await expect(student.getByRole('heading', { name: /Başarıyla Tamamlandı/ })).toBeVisible();
  await page.goto('/dashboard/exams');
  await card.getByRole('button', { name: 'Kapat' }).click();
  await expect(card.getByRole('button', { name: 'Yayınla' })).toBeVisible();
  await card.getByRole('link', { name: 'Yönet', exact: true }).click();
  await student.goto(await page.locator('a[href^="/exam/"]').evaluate((a: HTMLAnchorElement) => a.href));
  await student.getByPlaceholder('ör. 104').fill('912');
  await student.getByLabel(/Kişisel öğrenci kodu/).fill(code);
  await student.getByRole('button', { name: /Sınava Başla/ }).click();
  await expect(student.getByRole('heading', { name: /Başarıyla Tamamlandı/ })).toBeVisible();
  await expect(answer).toHaveCount(0);
  await student.close();
  await page.reload();
  await page.getByRole('link', { name: 'Yanıtları incele' }).click();
  await expect(page.getByText(/Öğrenci Yanıtı: 1 \/ 2/)).toBeVisible();
  await expect(page.getByText(/Analiz sırada/)).toBeVisible();
  for (const [n, text] of [[1, 'Birinci yanıt'], [2, 'İkinci yanıt']] as const) {
    await page.getByRole('button', { name: new RegExp('912.*Soru ' + n) }).click();
    await expect(page.getByText(text, { exact: true })).toBeVisible();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('link', { name: 'Ana Sayfa', exact: true }).click();
  await page.waitForURL('/dashboard');
  await page.getByRole('button', { name: 'Oturumu kapat' }).click();
  await page.waitForURL('/sign-in');
});
