'use client';

import { useEffect, useState } from 'react';
import { TeacherLink as Link } from '@/components/teacher/TeacherLink';
import {
  ArrowLeft,
  CheckCircle2,
  Edit3,
  RefreshCw,
  Sparkles,
  AlertTriangle,
  FileText,
  Image as ImageIcon,
  Mic,
  Check,
  X,
  MessageSquare,
  Award,
} from 'lucide-react';
import { submitTeacherReview, reanalyzeStudentResponse, refreshExamReviews } from '@/app/actions/multimodalActions';

const isPending = (row: any) =>
  ['RUNNING', 'QUEUED', 'RETRY_SCHEDULED'].includes(row?.ResponseProcessingJob?.[0]?.status);

export function ReviewWorkspace({
  examId,
  initialResponses,
}: {
  examId: string;
  initialResponses: any[];
}) {
  const [responses, setResponses] = useState(initialResponses);
  const [selectedId, setSelectedId] = useState(initialResponses[0]?.id);
  const [refreshError, setRefreshError] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedbackText, setFeedbackText] = useState<string>(initialResponses[0]?.teacherReviews?.[0]?.feedbackText ?? '');
  const [editedScore, setEditedScore] = useState<number | null>(initialResponses[0]?.teacherReviews?.[0]?.editedJson?.conceptualUnderstanding?.overallLevel?.score ?? null);

  const selectedIndex = Math.max(0, responses.findIndex(row => row.id === selectedId));
  const currentResp = responses[selectedIndex];
  const job = currentResp?.ResponseProcessingJob?.[0]?.status;
  const pending = isPending(currentResp);
  const waiting = responses.some(isPending);
  useEffect(() => {
    if (!waiting || isSubmitting) return;
    let stopped = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const rows = await refreshExamReviews(examId);
        if (stopped) return;
        setResponses(rows);
        if (!rows.some(isPending)) return;
      } catch {
        if (stopped) return;
      }
      if (++attempts >= 12) { setRefreshError(true); return; }
      timer = setTimeout(refresh, Math.min(15000, 2000 * attempts));
    };
    setRefreshError(false);
    timer = setTimeout(refresh, 300);
    return () => { stopped = true; clearTimeout(timer); };
  }, [examId, waiting, isSubmitting, refreshKey]);
  const aiAnalysis = job && job !== 'COMPLETED' ? null : currentResp?.aiAnalyses?.[0]?.analysisJson;
  const local = aiAnalysis && currentResp.aiAnalyses[0].modelName === 'tr-concept-review-v1';
  const concepts = aiAnalysis?.conceptualUnderstanding;

  const handleApprove = async (approved: boolean) => {
    if (!currentResp) return;
    setIsSubmitting(true);
    try {
      let editedJson = undefined;
      if (editedScore !== null && aiAnalysis) {
        editedJson = { conceptualUnderstanding: { overallLevel: { score: editedScore } } };
      }

      const saved = await submitTeacherReview({
        studentResponseId: currentResp.id,
        aiAnalysisId: currentResp.aiAnalyses?.[0]?.id || 'ai-1',
        approved,
        editedJson,
        feedbackText,
      });

      setResponses(prev => prev.map(row => row.id === currentResp.id
        ? { ...row, teacherReviews: [saved] } : row));
      alert('Değerlendirme kaydedildi.');
    } catch (err: any) {
      alert(err.message || 'Hata oluştu');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReanalyze = async () => {
    if (!currentResp) return;
    setIsSubmitting(true);
    try {
      await reanalyzeStudentResponse(currentResp.id);
      setEditedScore(null);
      setFeedbackText('');
      setResponses(prev => prev.map(row => row.id === currentResp.id
        ? { ...row, teacherReviews: [], ResponseProcessingJob: [{ status: 'QUEUED' }] } : row));
    } catch (err: any) {
      alert(err.message || 'Yeniden analiz başlatılamadı');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <Link
          href={`/dashboard/exams/${examId}`}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800"
        >
          <ArrowLeft className="w-4 h-4" /> Sınav Detayına Dön
        </Link>
        <span className="text-xs font-bold text-slate-600 bg-slate-100 px-3 py-1 rounded-full">
          {responses.length === 0
            ? 'İnceleme kuyruğu boş'
            : `Öğrenci Yanıtı: ${selectedIndex + 1} / ${responses.length}`}
        </span>
      </div>

      {responses.length === 0 ? (
        <div className="bg-white p-12 rounded-2xl border border-slate-200 text-center">
          <Sparkles className="w-12 h-12 text-slate-300 mx-auto mb-3" />
          <h3 className="font-bold text-slate-800">Henüz incelenecek öğrenci yanıtı bulunmuyor</h3>
          <p className="text-xs text-slate-500 mt-1">
            Öğrenciler sınavı teslim ettiğinde yanıtlar ve ön inceleme sonuçları burada görünür.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Student Roster Selector Sidebar */}
          <div className="lg:col-span-3 bg-white rounded-2xl border border-slate-200 p-4 space-y-2 max-h-[700px] overflow-y-auto">
            <h3 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-2">
              Öğrenci Listesi
            </h3>
            {responses.map((resp, idx) => {
              const student = resp.attempt?.studentRoster;
              const isApproved = (!resp.ResponseProcessingJob?.length || resp.ResponseProcessingJob[0].status === 'COMPLETED') && ['APPROVED', 'APPROVED_WITH_CHANGES'].includes(resp.teacherReviews?.[0]?.status);
              return (
                <button
                  key={resp.id}
                  onClick={() => {
                    setSelectedId(resp.id);
                    setEditedScore(resp.teacherReviews?.[0]?.editedJson?.conceptualUnderstanding?.overallLevel?.score ?? null);
                    setFeedbackText(resp.teacherReviews?.[0]?.feedbackText ?? '');
                  }}
                  className={`w-full text-left p-3 rounded-xl text-xs transition flex items-center justify-between ${
                    selectedIndex === idx
                      ? 'bg-indigo-50 border border-indigo-200 text-indigo-900 font-bold'
                      : 'hover:bg-slate-50 text-slate-700'
                  }`}
                >
                  <div>
                    <span className="block font-semibold">
                      {student?.firstName} {student?.lastName}
                    </span>
                    <span className="text-[11px] text-slate-400">No: {student?.schoolNumber} · {resp.question?.title} · {isApproved ? 'Onaylandı' : 'Bekliyor'}</span>
                  </div>
                  {isApproved !== undefined && (
                    <span
                      className={`w-2 h-2 rounded-full ${
                        isApproved ? 'bg-emerald-500' : 'bg-amber-500'
                      }`}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Response & AI Workspace Content */}
          <div className="lg:col-span-9 space-y-6">
            {/* Student Submission Card */}
            <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    Öğrenci: {currentResp.attempt?.studentRoster?.firstName}{' '}
                    {currentResp.attempt?.studentRoster?.lastName} (#{currentResp.attempt?.studentRoster?.schoolNumber})
                  </h2>
                  <p className="text-xs text-slate-500">{currentResp.question?.title}</p>
                </div>
                <button
                  onClick={handleReanalyze}
                  disabled={isSubmitting || pending}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 px-3 py-1.5 rounded-lg transition"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${pending && !refreshError ? 'animate-spin' : ''}`} />
                  {pending ? 'Analiz bekleniyor' : 'Yeniden Analiz Et'}
                </button>
              </div>

              {/* Multimodal Outputs Display */}
              <div className="space-y-3 text-xs">
                {/* Direct Typed Text */}
                {currentResp.textResponse?.content && (
                  <div className="p-3 bg-slate-50 rounded-xl border border-slate-200">
                    <span className="font-bold text-slate-700 flex items-center gap-1.5 mb-1">
                      <FileText className="w-4 h-4 text-indigo-600" /> Metin Cevap:
                    </span>
                    <p className="text-slate-800 leading-relaxed">{currentResp.textResponse.content}</p>
                  </div>
                )}

                {currentResp.images?.map((url: string | null, i: number) => url
                  ? <img key={i} src={url} alt={'Öğrenci görseli ' + (i + 1)} className="w-full rounded-xl" />
                  : <p key={i}>Görsel açılamadı. Sayfayı yenileyin.</p>)}
                {currentResp.audio && <audio controls preload="none" className="w-full" src={currentResp.audio} />}
                {currentResp.audio === null && <p>Ses kaydı açılamadı. Sayfayı yenileyin.</p>}
                {/* OCR Handwriting Extracted Text */}
                {currentResp.ocrResults?.[0] && (
                  <div className="p-3 bg-amber-50/60 rounded-xl border border-amber-200">
                    <span className="font-bold text-amber-900 flex items-center gap-1.5 mb-1">
                      <ImageIcon className="w-4 h-4 text-amber-600" /> El Yazısı Fotoğrafı (OCR Metni):
                    </span>
                    <p className="text-amber-950 leading-relaxed">
                      {currentResp.ocrResults[0].extractedText}
                    </p>
                  </div>
                )}

                {/* Audio Transcription Text */}
                {currentResp.transcriptions?.[0] && (
                  <div className="p-3 bg-indigo-50/60 rounded-xl border border-indigo-200">
                    <span className="font-bold text-indigo-900 flex items-center gap-1.5 mb-1">
                      <Mic className="w-4 h-4 text-indigo-600" /> Ses Kaydı Transkripsiyonu:
                    </span>
                    <p className="text-indigo-950 leading-relaxed">
                      {currentResp.transcriptions[0].transcriptText}
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Qualitative AI Analysis Result Panel */}
            <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm space-y-5">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-indigo-600" /> {local ? 'Yazılı yanıt ön incelemesi' : 'Yanıt analizi'}
                </h3>
                <span className="text-xs text-slate-500 font-semibold">
                  {local ? 'Kavram eşleştirme' : aiAnalysis ? currentResp.aiAnalyses[0].modelName : ''}
                </span>
              </div>

              {aiAnalysis ? (
                <div className="space-y-4 text-xs">
                  {local && (
                    <div className="space-y-2 rounded-xl bg-indigo-50 p-4 text-sm text-indigo-950">
                      <p className="font-semibold">{aiAnalysis.analysisSummary}</p>
                      <p>Bu inceleme kelime ve ifade eşleşmelerine dayanır. Eşleşme, yanıtın doğru olduğunu göstermez. Puanı siz belirleyin.</p>
                      <p><strong>Soru</strong> · {currentResp.question.questionText}</p>
                      {currentResp.question.teacherRubric && <p><strong>Puanlama ölçütü</strong> · {currentResp.question.teacherRubric}</p>}
                    </div>
                  )}
                  {/* Conceptual Level Score & Badge */}
                  <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                    <div>
                      <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider block">
                        {local ? 'Öğretmen puanı' : 'Kavramsal Anlama Düzeyi (0 - 4)'}
                      </span>
                      <div className="flex items-center gap-2 mt-1">
                        <span className="text-2xl font-black text-slate-900">
                          Puan: {editedScore !== null ? editedScore : aiAnalysis.conceptualUnderstanding?.overallLevel?.score ?? '—'} / 4
                        </span>
                        {!local && <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-indigo-100 text-indigo-800">
                          Güven Oranı: %{Math.round((aiAnalysis.analysisConfidence ?? 0) * 100)}
                        </span>}
                      </div>
                      <p className="text-slate-600 mt-1">
                        {local ? 'Kaydetmek için 0 ile 4 arasında bir puan seçin.' : concepts?.overallLevel?.explanation || aiAnalysis.analysisSummary}
                      </p>
                    </div>

                    {/* Score Editor Override Buttons */}
                    <div className="flex items-center gap-1 bg-white p-1 rounded-xl border border-slate-200">
                      {[0, 1, 2, 3, 4].map((s) => (
                        <button
                          key={s}
                          type="button"
                          onClick={() => setEditedScore(s)}
                          className={`w-7 h-7 rounded-lg font-bold text-xs transition ${
                            (editedScore !== null ? editedScore : aiAnalysis.conceptualUnderstanding?.overallLevel?.score) === s
                              ? 'bg-indigo-600 text-white'
                              : 'text-slate-600 hover:bg-slate-100'
                          }`}
                        >
                          {s}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Evidence & Misconception Breakdown */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="p-4 rounded-xl bg-emerald-50/50 border border-emerald-100 text-emerald-900 space-y-2">
                      <span className="font-bold text-emerald-800 block">{local ? 'Yanıtta geçen kavramlar' : 'Doğru ifade edilen kavramlar'}</span>
                      {local && !concepts.partiallyCorrectIdeas.length && <p>Doğrudan eşleşme bulunamadı.</p>}
                      {((local ? concepts.partiallyCorrectIdeas : concepts?.correctIdeas) || []).map((idea: any, idx: number) => (
                        <div key={idx} className="text-xs">
                          • <span className="font-semibold">{idea.idea}:</span> "{idea.evidence}"
                        </div>
                      ))}
                    </div>

                    <div className="p-4 rounded-xl bg-amber-50/50 border border-amber-100 text-amber-900 space-y-2">
                      <span className="font-bold text-amber-800 block">{local ? 'Metinde eşleşmeyen kavramlar' : 'Kavram yanılgıları'}</span>
                      {local && (concepts.missingExpectedConcepts.length
                        ? concepts.missingExpectedConcepts.map((c: any) => <p key={c.concept}>• {c.concept}</p>)
                        : <p>Listelenecek kavram yok.</p>)}
                      {local && !!concepts.misconceptions.length && <p className="font-semibold border-t border-amber-200 pt-2">Kontrol edilmesi gereken ifadeler</p>}
                      {(aiAnalysis.conceptualUnderstanding?.misconceptions || []).map((m: any, idx: number) => (
                        <div key={idx} className="text-xs">
                          {local ? <><strong>{m.title}</strong><blockquote className="my-1 italic">“{m.evidence}”</blockquote></> : <strong>{m.code} </strong>}
                          {m.explanation || m.title}
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Teacher Feedback & Approval Form */}
                  {local && <p className="text-sm text-slate-700"><strong>Önerilen takip sorusu</strong> · {aiAnalysis.recommendedTeacherFeedback.promptingQuestion}</p>}
                  <div className="pt-3 border-t border-slate-100 space-y-3">
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">
                        Öğrenciye İletilecek Öğretmen Geri Bildirimi
                      </label>
                      <textarea aria-label="Öğretmen geri bildirimi"
                        rows={2}
                        placeholder={aiAnalysis.recommendedTeacherFeedback?.strength || 'Geri bildirim yazınız...'}
                        value={feedbackText}
                        onChange={(e) => setFeedbackText(e.target.value)}
                        className="w-full p-2.5 border border-slate-200 rounded-xl text-xs"
                      />
                    </div>

                    <div className="flex flex-wrap justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => handleApprove(false)}
                        disabled={isSubmitting || (local && editedScore === null)}
                        className="disabled:opacity-50 disabled:cursor-not-allowed px-4 py-2 rounded-xl bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 font-semibold transition flex items-center gap-1.5"
                      >
                        <Edit3 className="w-3.5 h-3.5" /> {local ? 'Puanı ve geri bildirimi kaydet' : 'Düzeltmelerle Onayla'}
                      </button>
                      {!local && <button
                        type="button"
                        onClick={() => handleApprove(true)}
                        disabled={isSubmitting || editedScore !== null}
                        className="disabled:opacity-50 px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold transition flex items-center gap-1.5"
                      >
                        <Check className="w-3.5 h-3.5" /> Yapay Zeka Analizini Onayla
                      </button>}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-sm text-slate-700" role="status">
                  {refreshError && pending ? 'Yanıt kayıtlı. İnceleme henüz tamamlanmadı.'
                    : job === 'FAILED' ? 'Analiz tamamlanamadı. Yeniden analiz etmeyi deneyin.'
                    : job === 'RETRY_SCHEDULED' ? 'Analiz tekrar denenecek.'
                    : pending ? 'Yanıt alındı. Analiz sırada veya işleniyor.' : 'Bu yanıt için henüz analiz yok.'}
                  <button className="ml-2 p-2 font-semibold text-indigo-700 underline" type="button"
                    onClick={() => pending ? setRefreshKey(k => k + 1) : window.location.reload()}>Durumu yenile</button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
