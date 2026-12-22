'use client';

import { useState, useEffect, useRef } from 'react';
import {
  FileText,
  Image as ImageIcon,
  Mic,
  Send,
  CheckCircle2,
  Upload,
  Square,
} from 'lucide-react';
import {
  createStudentMediaUploadTarget,
  saveStudentResponse,
  submitStudentExamAttempt,
} from '@/app/actions/studentExamActions';
import { selectAudioRecordingMimeType } from '@/lib/browserMediaRecorder';
import { mediaUploadErrorMessage, uploadBlobToSignedUrl } from '@/lib/browserMediaUpload';

export function StudentExamPortal({
  initialAttempt,
  shortCode,
}: {
  initialAttempt: any;
  shortCode: string;
}) {
  type MediaItem = { storageValue: string; previewUrl: string };
  const [activeQuestionIdx, setActiveQuestionIdx] = useState(0);
  const [activeMode, setActiveMode] = useState<'text' | 'image' | 'audio'>('text');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(Boolean(initialAttempt.submitted) || initialAttempt.status === 'SUBMITTED');

  const [saving, setSaving] = useState(false);
  const [requestingMic, setRequestingMic] = useState(false);
  const [dirty, setDirty] = useState<Record<string, boolean>>({});
  const [notice, setNotice] = useState('');
  const draftKey = 'edu-text-v1:' + initialAttempt.id;
  const markDirty = (id: string) => {
    setDirty(prev => ({ ...prev, [id]: true }));
    setNotice('');
  };

  // Response state maps per question ID
  const questions = initialAttempt.exam?.questions || [];
  const currentQ = questions[activeQuestionIdx];

  const [typedTexts, setTypedTexts] = useState<Record<string, string>>({});
  const [imageLists, setImageLists] = useState<Record<string, MediaItem[]>>({});
  const [audioUrls, setAudioUrls] = useState<Record<string, MediaItem>>({});
  const [audioDurations, setAudioDurations] = useState<Record<string, number>>({});
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [audioError, setAudioError] = useState('');
  const [mediaError, setMediaError] = useState('');
  const [mediaUploadCount, setMediaUploadCount] = useState(0);
  const objectUrls = useRef(new Set<string>());
  function releasePreview(url: string) {
    if (objectUrls.current.delete(url)) URL.revokeObjectURL(url);
  }
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaChunksRef = useRef<Blob[]>([]);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordingQuestionIdRef = useRef<string | null>(null);
  const recordingStartedAtRef = useRef<number | null>(null);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    // Populate existing responses
    const initialTyped: Record<string, string> = {};
    const initialImgs: Record<string, MediaItem[]> = {};
    const initialAuds: Record<string, MediaItem> = {};
    const initialAudioDurations: Record<string, number> = {};

    for (const r of initialAttempt.responses || []) {
      if (r.textResponse?.content) initialTyped[r.questionId] = r.textResponse.content;
      if (r.imageResponses?.length > 0) {
        initialImgs[r.questionId] = r.imageResponses.map((i: any) => ({
          storageValue: i.storageUrl || i.url,
          previewUrl: i.signedUrl || i.storageUrl || i.url,
        }));
      }
      if (r.audioResponse?.storageUrl || r.audioResponse?.url) {
        initialAuds[r.questionId] = {
          storageValue: r.audioResponse.storageUrl || r.audioResponse.url,
          previewUrl: r.audioResponse.signedUrl || r.audioResponse.storageUrl || r.audioResponse.url,
        };
        initialAudioDurations[r.questionId] = r.audioResponse.durationSeconds || 0;
      }
    }

    try {
      if (isSubmitted) sessionStorage.removeItem(draftKey);
      else {
        const drafts = JSON.parse(sessionStorage.getItem(draftKey) || '{}');
        for (const { id } of questions) {
          if (typeof drafts[id] === 'string' && drafts[id] !== (initialTyped[id] ?? '')) {
            initialTyped[id] = drafts[id];
            markDirty(id);
          }
        }
      }
    } catch { /* Storage may be disabled on shared devices. */ }
    setTypedTexts(initialTyped);
    setImageLists(initialImgs);
    setAudioUrls(initialAuds);
    setAudioDurations(initialAudioDurations);
  }, [draftKey]);

  const busy = saving || isSubmitting || mediaUploadCount > 0 || requestingMic;
  const hasChanges = Object.values(dirty).some(Boolean);
  useEffect(() => {
    if (isSubmitted || (!hasChanges && !busy && !isRecording)) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [isSubmitted, hasChanges, busy, isRecording]);

  function draft(id: string, value?: string) {
    try {
      const data = JSON.parse(sessionStorage.getItem(draftKey) || '{}');
      if (value === undefined) delete data[id];
      else data[id] = value;
      if (Object.keys(data).length) sessionStorage.setItem(draftKey, JSON.stringify(data));
      else sessionStorage.removeItem(draftKey);
    } catch { setNotice('Tarayıcı taslağı saklayamadı. Kaydet düğmesini kullanın.'); }
  }

  useEffect(() => {
    return () => {
      for (const url of objectUrls.current) releasePreview(url);
      if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  const uploadStudentBlob = async (input: {
    blob: Blob;
    fileName: string;
    kind: 'image' | 'audio';
    questionId: string;
  }): Promise<MediaItem> => {
    setMediaError('');
    setMediaUploadCount((count) => count + 1);
    try {
      const result = await createStudentMediaUploadTarget({
        shortCode, attemptId: initialAttempt.id,
        questionId: input.questionId,
        kind: input.kind,
        mimeType: input.blob.type,
        fileSize: input.blob.size,
      });
      if (!result.ok) throw new Error(result.error);

      await uploadBlobToSignedUrl({
        target: result.target,
        blob: input.blob,
        fileName: input.fileName,
      });
      const previewUrl = URL.createObjectURL(input.blob);
      objectUrls.current.add(previewUrl);
      return { storageValue: result.target.storageReference, previewUrl };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const publicMessage = message && !message.startsWith('MEDIA_')
        ? message
        : mediaUploadErrorMessage(error);
      setMediaError(publicMessage);
      throw error;
    } finally {
      setMediaUploadCount((count) => Math.max(0, count - 1));
    }
  };

  async function persist(id: string) {
    await saveStudentResponse({
      shortCode, attemptId: initialAttempt.id, questionId: id,
      typedText: typedTexts[id] ?? '',
      imageUrls: (imageLists[id] || []).map(item => item.storageValue),
      audioUrl: audioUrls[id]?.storageValue || '',
      audioDuration: audioDurations[id] || 0,
    });
    draft(id);
    setDirty(prev => ({ ...prev, [id]: false }));
  }

  const handleSaveCurrentResponse = async () => {
    if (!currentQ || busy || isRecording) return;
    setSaving(true);
    try {
      await persist(currentQ.id);
      setNotice('Yanıt kaydedildi.');
    } catch {
      setNotice('Kaydedilemedi. Bağlantınızı ve sınavın açık olduğunu kontrol edip yeniden deneyin.');
    } finally { setSaving(false); }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!currentQ || !e.target.files) return;
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if ((imageLists[currentQ.id] || []).length >= 5) {
      setMediaError('Bir soru için en fazla 5 görsel yükleyebilirsiniz.');
      return;
    }

    try {
      const uploaded = await uploadStudentBlob({
        blob: file,
        fileName: file.name,
        kind: 'image',
        questionId: currentQ.id,
      });
      markDirty(currentQ.id);
      setImageLists((current) => ({
        ...current,
        [currentQ.id]: [...(current[currentQ.id] || []), uploaded],
      }));
    } catch {
      // uploadStudentBlob exposes a safe, actionable message in the page.
    }
  };

  const handleAudioRecording = async () => {
    if (!currentQ) return;
    if (isRecording) {
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      return;
    }

    setAudioError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setAudioError('Bu tarayıcı ses kaydını desteklemiyor. Güncel bir tarayıcı kullanınız.');
      return;
    }

    try {
      setRequestingMic(true);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      const mimeType = selectAudioRecordingMimeType((candidate) =>
        MediaRecorder.isTypeSupported(candidate)
      );
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      const questionId = currentQ.id;

      mediaStreamRef.current = stream;
      mediaRecorderRef.current = recorder;
      mediaChunksRef.current = [];
      recordingQuestionIdRef.current = questionId;
      recordingStartedAtRef.current = Date.now();
      setRecordingSeconds(0);

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) mediaChunksRef.current.push(event.data);
      };
      recorder.onerror = () => setAudioError('Ses kaydı sırasında bir hata oluştu.');
      recorder.onstop = async () => {
        if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
        recordingTimerRef.current = null;
        stream.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
        mediaRecorderRef.current = null;
        setIsRecording(false);

        const durationSeconds = Math.max(
          1,
          Math.round((Date.now() - (recordingStartedAtRef.current || Date.now())) / 1000)
        );
        const blob = new Blob(mediaChunksRef.current, {
          type: recorder.mimeType || mimeType || 'audio/webm',
        });
        mediaChunksRef.current = [];
        if (blob.size === 0) {
          setAudioError('Ses kaydı boş oluştu. Mikrofonunuzu kontrol edip tekrar deneyiniz.');
          return;
        }

        try {
          const recordedQuestionId = recordingQuestionIdRef.current || questionId;
          const extension = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
          const uploaded = await uploadStudentBlob({
            blob,
            fileName: `ses-kaydi.${extension}`,
            kind: 'audio',
            questionId: recordedQuestionId,
          });
          if (audioUrls[recordedQuestionId]) releasePreview(audioUrls[recordedQuestionId].previewUrl);
          markDirty(recordedQuestionId);
          setAudioUrls((current) => ({
            ...current,
            [recordedQuestionId]: uploaded,
          }));
          setAudioDurations((current) => ({
            ...current,
            [recordedQuestionId]: durationSeconds,
          }));
        } catch {
          setAudioError('Ses kaydı güvenli depolama alanına yüklenemedi. Lütfen tekrar deneyiniz.');
        }
      };

      recorder.start(250);
      setIsRecording(true);
      recordingTimerRef.current = setInterval(
        () => setRecordingSeconds((seconds) => seconds + 1),
        1000
      );
    } catch (error) {
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
      setIsRecording(false);
      setAudioError(
        error instanceof DOMException && error.name === 'NotAllowedError'
          ? 'Mikrofon izni verilmedi. Tarayıcı izinlerinden mikrofonu etkinleştiriniz.'
          : 'Mikrofona erişilemedi. Cihaz bağlantısını ve tarayıcı izinlerini kontrol ediniz.'
      );
    } finally { setRequestingMic(false); }
  };

  const handleSubmitAttempt = async () => {
    if (busy || isRecording) return;
    const empty = questions.filter(({ id }: { id: string }) =>
      !typedTexts[id]?.trim() && !imageLists[id]?.length && !audioUrls[id]).length;
    if (empty === questions.length) {
      setNotice('Göndermek için en az bir soruyu yanıtlayın.');
      return;
    }
    if (!confirm((empty ? empty + ' soru boş. ' : '') + 'Sınavı tamamlayıp göndermek istiyor musunuz?')) return;
    setIsSubmitting(true);
    try {
      for (const { id } of questions) if (dirty[id]) await persist(id);
      await submitStudentExamAttempt(shortCode, initialAttempt.id);
      setIsSubmitted(true);
    } catch {
      setNotice('Teslim doğrulanamadı. Bağlantınızı kontrol edip yeniden deneyin. Bu sayfayı kapatmayın.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isSubmitted && (initialAttempt.status !== 'IN_PROGRESS' || initialAttempt.exam.status !== 'PUBLISHED')) {
    return <p role="status" className="p-8">Bu sınav yanıt kabul etmiyor. Öğretmeninize danışın.</p>;
  }

  if (isSubmitted) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xl max-w-md w-full p-8 text-center space-y-4">
          <div className="w-16 h-16 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto">
            <CheckCircle2 className="w-10 h-10" />
          </div>
          <h1 className="text-xl font-bold text-slate-900">Sınavınız Başarıyla Tamamlandı!</h1>
          <p className="text-xs text-slate-600 leading-relaxed">
            Yanıtlarınız kaydedildi. Öğretmeninizin paylaştığı geri bildirimleri görmek için bu sayfayı yenileyin veya kişisel kodunuzla tekrar giriş yapın.
          </p>
          {questions.map((question: { id: string; title: string }) => {
            const note = initialAttempt.responses.find((r: { questionId: string }) => r.questionId === question.id)?.feedback;
            return note ? <div className="rounded-xl bg-indigo-50 p-4 text-left" key={question.id}><strong>{question.title}</strong><p>{note}</p></div> : null;
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 p-4 md:p-8 space-y-6 max-w-5xl mx-auto">
      {/* Header Banner */}
      <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <span className="text-[11px] font-bold text-indigo-600 uppercase tracking-wider block">
            {initialAttempt.exam?.subject}
          </span>
          <h1 className="text-xl font-bold text-slate-900">{initialAttempt.exam?.title}</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Öğrenci: {initialAttempt.studentRoster?.firstName} {initialAttempt.studentRoster?.lastName} (No: {initialAttempt.studentRoster?.schoolNumber})
          </p>
        </div>

        <button
          onClick={handleSubmitAttempt}
          disabled={busy || isRecording}
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs transition shadow-sm shrink-0"
        >
          <Send className="w-4 h-4" />
          {isSubmitting ? 'Gönderiliyor...' : 'Sınavı Tamamla ve Gönder'}
        </button>
      </div>

      <p role="status" className="text-sm font-medium text-indigo-800">{notice || (hasChanges ? 'Kaydedilmemiş yanıtlarınız var. Gönderirken tümü kaydedilecek.' : '')}</p>
      {/* Question Selector Tabs */}
      <div className="flex gap-2 border-b border-slate-200 pb-2 overflow-x-auto">
        {questions.map((q: any, idx: number) => (
          <button
            key={q.id}
            disabled={busy || isRecording}
            onClick={() => { setActiveQuestionIdx(idx); setNotice(''); setActiveMode('text'); }}
            className={`px-4 py-2 rounded-xl text-xs font-bold transition whitespace-nowrap ${
              activeQuestionIdx === idx
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
            }`}
          >
            Soru {idx + 1}{dirty[q.id] ? ' •' : ''}
          </button>
        ))}
      </div>

      {/* Question Detail & Response Area */}
      {currentQ && (
        <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-sm space-y-5">
          <div className="space-y-2">
            <h2 className="text-base font-bold text-slate-900">{currentQ.title}</h2>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-100 text-sm text-slate-800 leading-relaxed">
              {currentQ.questionText}
            </div>
          </div>

          {/* Response Mode Selector Tabs */}
          <div className="pt-2 border-t border-slate-100 space-y-4">
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">
              Yanıtlama Yöntemi Seçiniz:
            </span>

            <div className="flex flex-wrap gap-2">
              <button
                disabled={busy || isRecording} onClick={() => setActiveMode('text')}
                className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold transition ${
                  activeMode === 'text'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <FileText className="w-4 h-4" /> Yazılı Yanıt
              </button>

              <button
                disabled={busy || isRecording} onClick={() => setActiveMode('image')}
                className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold transition ${
                  activeMode === 'image'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <ImageIcon className="w-4 h-4" /> El Yazısı Fotoğrafı Yükle
              </button>

              <button
                disabled={busy || isRecording} onClick={() => setActiveMode('audio')}
                className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold transition ${
                  activeMode === 'audio'
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <Mic className="w-4 h-4" /> Sesli Açıklama Kaydet
              </button>
            </div>

            {mediaUploadCount > 0 && (
              <div className="p-3 bg-indigo-50 rounded-lg border border-indigo-200 text-indigo-700 text-xs" role="status" aria-live="polite">
                Medya güvenli depolama alanına yükleniyor…
              </div>
            )}

            {mediaError && (
              <div className="p-3 bg-red-50 rounded-lg border border-red-200 text-red-700 text-xs" role="alert">
                {mediaError}
              </div>
            )}

            {/* Input Panels */}
            {activeMode === 'text' && (
              <div>
                <textarea
                  rows={5}
                  placeholder="Cevabınızı buraya yazınız..."
                  value={typedTexts[currentQ.id] || ''}
                  disabled={busy || isRecording}
                  onChange={(e) => {
                    setTypedTexts({ ...typedTexts, [currentQ.id]: e.target.value });
                    draft(currentQ.id, e.target.value);
                    markDirty(currentQ.id);
                  }}
                  className="w-full p-3.5 border border-slate-200 rounded-xl text-xs leading-relaxed focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500"
                />
              </div>
            )}

            {activeMode === 'image' && (
              <div className="space-y-3 text-xs">
                <div className="p-6 border-2 border-dashed border-slate-200 rounded-xl text-center space-y-2 bg-slate-50">
                  <Upload className="w-8 h-8 text-slate-400 mx-auto" />
                  <p className="font-semibold text-slate-700">Kağıttaki El Yazısı Cevabınızın Fotoğrafını Yükleyin</p>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    onChange={handleFileUpload}
                    disabled={busy}
                    className="max-w-full text-xs text-slate-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-indigo-50 file:text-indigo-700 hover:file:bg-indigo-100"
                  />
                </div>

                {(imageLists[currentQ.id] || []).length > 0 && (
                  <div className="flex gap-2 overflow-x-auto pt-2">
                    {imageLists[currentQ.id].map((image, idx) => (
                      <div key={idx} className="w-20 h-20 rounded-lg overflow-hidden border border-slate-200 relative shrink-0">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={image.previewUrl} alt={`Cevap görseli ${idx + 1}`} className="w-full h-full object-cover" />
                        <button type="button" disabled={busy || isRecording} aria-label={`Görsel ${idx + 1} kaldır`}
                          className="absolute right-0 top-0 h-8 w-8 rounded-bl-xl bg-slate-900 text-lg text-white"
                          onClick={() => {
                            releasePreview(image.previewUrl);
                            setImageLists(prev => ({ ...prev, [currentQ.id]: prev[currentQ.id].filter(item => item !== image) }));
                            markDirty(currentQ.id);
                            setMediaError('');
                          }}>×</button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeMode === 'audio' && (
              <div className="p-6 border border-slate-200 rounded-xl bg-slate-50 text-center space-y-3 text-xs">
                <p className="font-semibold text-slate-700">Sözlü Açıklama Kaydı</p>
                <button
                  type="button"
                  onClick={handleAudioRecording}
                  disabled={busy}
                  className={`px-5 py-2.5 rounded-xl text-white font-bold transition inline-flex items-center gap-2 ${
                    isRecording ? 'bg-red-600 animate-pulse' : 'bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed'
                  }`}
                >
                  {isRecording ? (
                    <>
                      <Square className="w-4 h-4" /> Kaydı Durdur
                    </>
                  ) : (
                    <>
                      <Mic className="w-4 h-4" /> Ses Kaydını Başlat
                    </>
                  )}
                </button>

                {isRecording && (
                  <div className="font-mono text-red-700" aria-live="polite">
                    Kayıt süresi: {recordingSeconds} sn
                  </div>
                )}

                {audioError && (
                  <div className="p-3 bg-red-50 rounded-lg border border-red-200 text-red-700" role="alert">
                    {audioError}
                  </div>
                )}

                {audioUrls[currentQ.id] && (
                  <div className="p-3 bg-white rounded-lg border border-slate-200 space-y-2 text-emerald-700 font-bold">
                    <div>✓ Ses kaydı eklendi ({audioDurations[currentQ.id] || 0} sn)</div>
                    <audio controls src={audioUrls[currentQ.id].previewUrl} className="w-full" />
                    <button type="button" disabled={busy || isRecording} className="p-2 text-red-700" onClick={() => {
                      releasePreview(audioUrls[currentQ.id].previewUrl);
                      setAudioUrls(prev => {
                        const next = { ...prev };
                        delete next[currentQ.id];
                        return next;
                      });
                      markDirty(currentQ.id);
                    }}>Kaydı kaldır</button>
                  </div>
                )}
              </div>
            )}

            <div className="pt-2 flex justify-end">
              <button
                type="button"
                onClick={handleSaveCurrentResponse}
                disabled={busy || isRecording}
                className="px-4 py-2 rounded-xl bg-slate-900 text-white font-semibold text-xs hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed transition"
              >
                {saving ? 'Kaydediliyor…' : mediaUploadCount > 0 ? 'Medya Yükleniyor…' : 'Bu Sorunun Yanıtını Kaydet'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
