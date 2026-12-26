import type { QualitativeAnalysisInput, QualitativeAnalysisResult } from './aiProvider';
import { QualitativeAnalysisSchema } from './zodSchemas';

export const TEXT_REVIEW_MODEL = 'tr-concept-review-v1';

function words(s: string): string[] {
  return s.normalize('NFC').toLocaleLowerCase('tr-TR').match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Keep inflection matching narrow. A mention is never proof of understanding.
function matches(word: string, term: string) {
  if (word === term) return true;
  if (term.length < 3 || !word.startsWith(term)) return false;
  return /^(?:[yns]?[ıiuü]|[yn]?[ae]|n?[dt][ae]n?|n?[ıiuü]n|l[ae]r|y?l[ae])$/.test(word.slice(term.length));
}

function containsPhrase(tokens: string[], phrase: string[]) {
  return phrase.length > 0 && tokens.some((_, i) =>
    phrase.every((term, j) => matches(tokens[i+j] ?? '', term)));
}

function conceptMention(tokens: string[], label: string) {
  const terms = words(label);
  if (containsPhrase(tokens, terms)) return true;
  const name = terms.join(' ');
  // Common paraphrases of heat transfer. Only use these for the named concepts.
  const heat = tokens.some(w => ['ısı', 'ısının', 'ısıyı', 'ısıya'].includes(w));
  const transfer = tokens.some(w => /^(aktarıl|aktarır|geçer|geçti|geçiş|ilet|akar|akış)/.test(w));
  const hot = tokens.some(w => /^sıca[kğ](?!lık)/.test(w));
  const cold = tokens.some(w => /^soğu[kğ]/.test(w));
  const gradient = tokens.some(w => w.startsWith('sıcaklı')) &&
    tokens.some(w => w.startsWith('yüksek')) && tokens.some(w => w.startsWith('düşük'));
  if (name === 'ısı iletimi') return heat && tokens.some(w => /^ilet(im|ilir|ilerek|ir|ken|ti|erek)/.test(w));
  if (name === 'sıcaklık farkı') return (hot && cold) || gradient;
  if (name === 'ısı aktarımının yönü') return heat && transfer && ((hot && cold) || gradient);
  return false;
}

export function reviewText(input: QualitativeAnalysisInput): QualitativeAnalysisResult {
  const text = input.typedText?.trim();
  if (!text || input.audioTranscript || input.ocrText || input.visualFindings) {
    throw new Error('TEXT_ONLY_REQUIRED');
  }
  const sentences = (text.match(/[^.!?\n]+[.!?]*/g) ?? []).map(s => ({
    quote: s.trim(), tokens: words(s),
  }));
  const concepts = [...new Map(input.expectedConcepts.filter(c => words(c.conceptName).length)
    .map(c => [words(c.conceptName).join(' '), c])).values()];
  const mentions = [];
  const missing = [];
  for (const concept of concepts) {
    const match = sentences.find(s => conceptMention(s.tokens, concept.conceptName));
    if (match) {
      mentions.push({ idea: concept.conceptName, evidence: match.quote, sourceMode: 'DIRECT_TEXT', confidence: 0 });
    } else {
      missing.push({ concept: concept.conceptName, importance: concept.isEssential ? 'essential' : 'supporting',
        explanation: 'Doğrudan bir ifade bulunamadı. Farklı anlatımları kontrol edin.' });
    }
  }
  const check = input.misconceptions.flatMap(m => {
    const phrase = words(m.title);
    const match = sentences.find(s => containsPhrase(s.tokens, phrase));
    return match ? [{ code: m.code, title: m.title, evidence: match.quote, sourceMode: 'DIRECT_TEXT',
      status: 'INSUFFICIENT_EVIDENCE', teacherDefined: true, confidence: 0,
      explanation: 'Benzer ifade bulundu. Öğrenci bu görüşü savunuyor mu, yoksa reddediyor mu?' }] : [];
  });
  // Surface an observation for the teacher, including quotes that may be
  // negated or challenged by the student. Never count it as a confirmed error.
  const heatQuestion = concepts.some(c => words(c.conceptName).includes('ısı'));
  const confusion = heatQuestion && sentences.find(s =>
    /(?:^| )sıcaklık (?:alışverişi|aktarımı|geçer|aktarılır|iletilir|akışı)(?: |$)/.test(s.tokens.join(' ')) &&
    !s.tokens.some(w => ['değil', 'değildir', 'yanlış', 'yanlıştır', 'hatalı', 'hatalıdır'].includes(w)));
  if (confusion) {
    check.push({ code: 'HEAT-TEMPERATURE', title: 'Isı ve sıcaklık ayrımı', evidence: confusion.quote,
      sourceMode: 'DIRECT_TEXT', status: 'INSUFFICIENT_EVIDENCE', teacherDefined: false, confidence: 0,
      explanation: 'Öğrenci ısı ile sıcaklığı karıştırmış olabilir. Sıcaklık farkı nedeniyle aktarılan enerjiye ısı denir. Sıcaklık ise ölçülen bir büyüklüktür.' });
  }
  const summary = concepts.length
    ? mentions.length
      ? 'Beklenen ' + concepts.length + ' kavramdan ' + mentions.length + ' tanesi için metinde ifade bulundu.'
      : 'Beklenen ' + concepts.length + ' kavramla doğrudan eşleşme bulunamadı. Öğrenci farklı sözcükler kullanmış olabilir.'
    : 'Bu soruda beklenen kavram tanımlanmamış. Yanıtı soru ve puanlama ölçütüyle karşılaştırın.';
  const prompt = confusion
    ? 'Sıcak ve soğuk iki cisim temas ettiğinde aralarında ne aktarılır? Termometrede okuduğumuz değer neyi gösterir?'
    : missing.length
    ? '“' + missing[0].concept + '” kavramını bu örnek üzerinden nasıl açıklarsın?'
    : 'Yanıtındaki neden-sonuç ilişkisini hangi gözlemle desteklersin?';
  const analysisJson = QualitativeAnalysisSchema.parse({
    schemaVersion: '1.0.0', analysisSummary: summary, responseModes: ['DIRECT_TEXT'],
    processingCompleteness: { typedTextAvailable: true, partialAnalysis: true },
    extractedContent: { typedText: text },
    conceptualUnderstanding: {
      partiallyCorrectIdeas: mentions, missingExpectedConcepts: missing, misconceptions: check,
      overallLevel: { score: null, confidence: 0, explanation: summary },
    },
    representationAnalysis: { confidence: 0 }, higherOrderThinking: {}, argumentation: {},
    crossModalConsistency: { status: 'SINGLE_MODE_ONLY' },
    recommendedTeacherFeedback: { promptingQuestion: prompt },
    analysisConfidence: 0, requiresTeacherReview: true, reviewReasons: ['TEACHER_SCORING_REQUIRED'],
  });
  return { analysisJson, rawOutput: JSON.stringify(analysisJson), confidence: 0,
    requiresTeacherReview: true, reviewReasons: analysisJson.reviewReasons, promptVersion: 'tr-1.1',
    modelName: TEXT_REVIEW_MODEL, tokenUsage: 0, estimatedCost: 0, latencyMs: 0 };
}
