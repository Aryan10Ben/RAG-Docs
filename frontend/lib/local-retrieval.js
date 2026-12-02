/** SourceLens's lightweight, offline lexical retrieval.
 * This is a deterministic extractive baseline, NOT semantic embeddings or an LLM.
 * Keep retrieval, citation selection, and abstention grounded in uploaded text.
 */
export const LOCAL_MODEL = "local-hashed-lexical-v1";
const D = 512;
const STOPWORDS = new Set("a an the and or but if of on in at for to from with by as is are was were be been being do does did have has had it its this that these those i you your my our their they he she we them what which who why how where when can could should would will shall about into over under there here than then also all any some each every please tell give explain describe me us document pdf answer question according based".split(" "));
// Generic terms can match almost any PDF and should not count as evidence of an answer.
const QUESTION_FILLERS = new Set("project study research paper report file content document details information key main name topic section sectioned thing something work".split(" "));
const ALIASES = new Map(Object.entries({
  aim: "objective", goal: "objective", purpose: "objective", intention: "objective",
  finding: "result", outcome: "result", conclusion: "result",
  architecture: "design", structure: "design",
  advantage: "benefit", drawback: "limitation", disadvantage: "limitation",
  methodology: "method", procedure: "method",
}));

export function terms(value) {
  const matches = String(value || "").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  return matches.filter((term) => term.length > 1 && !STOPWORDS.has(term)).map((term) => {
    // Light English stemming; other scripts stay intact.
    if (/^[a-z0-9]+$/.test(term)) {
      if (term.length > 6 && term.endsWith("ing")) term = term.slice(0, -3);
      else if (term.length > 5 && term.endsWith("ed")) term = term.slice(0, -2);
      else if (term.length > 4 && term.endsWith("s") && !term.endsWith("ss")) term = term.slice(0, -1);
    }
    return ALIASES.get(term) || term;
  });
}

function salientTerms(question) {
  return [...new Set(terms(question).filter((term) => !QUESTION_FILLERS.has(term)))];
}

function hash(word) {
  let output = 2166136261;
  for (let index = 0; index < word.length; index++) {
    output ^= word.charCodeAt(index);
    output = Math.imul(output, 16777619);
  }
  return output >>> 0;
}

export function lexicalEmbedding(text) {
  const embedding = new Array(D).fill(0);
  const counts = new Map();
  for (const token of terms(text)) counts.set(token, (counts.get(token) || 0) + 1);
  for (const [term, count] of counts) {
    embedding[hash(term) % D] += 1 + Math.log(count);
  }
  const norm = Math.sqrt(embedding.reduce((sum, value) => sum + value * value, 0)) || 1;
  return embedding.map((value) => Math.round((value / norm) * 1e6) / 1e6);
}

/** Overview requests need source excerpts, not an empty vector/false refusal. */
export function isOverviewQuestion(question) {
  const q = String(question || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!q) return false;
  if (/\b(summariz(?:e|ation)|summaris(?:e|ation)|summary|overview|synopsis|gist|highlights?|key findings?|key points?|key takeaways?|main ideas?|main points?|main themes?|main topics?)\b/.test(q)) return true;
  if (/\b(?:what|tell|explain|describe|discuss|introduce)\b.{0,55}\b(?:this|the|my|uploaded)\s+(?:pdf|document|file|report|text)\b/.test(q) &&
      /\b(?:about|cover|contain|explain|describe|discuss|tell|understand)\b/.test(q)) return true;
  if (/^(?:explain|describe|walk me through|tell me about|read)\s+(?:this|the|my|uploaded|it)?\s*(?:pdf|document|file|report|text|content|it)?[.!?]*$/.test(q)) return true;
  if (/^(?:what(?:'s| is)\s+(?:it|this)\s+about|how\s+(?:does|do)\s+(?:it|this)\s+work)[.!?]*$/.test(q)) return true;
  if (/\bmain (?:purpose|objective|goal)\b.{0,25}\b(?:pdf|document|report|file)\b/.test(q)) return true;
  return false;
}

export function lexicalMatchCount(question, text) {
  const query = salientTerms(question);
  if (!query.length) return 0;
  const content = new Set(terms(text));
  return query.reduce((score, token) => score + (content.has(token) ? 1 : 0), 0);
}

function extractSentences(raw) {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  return text.split(/(?<=[.!?\u0964])\s+/).map((sentence) => sentence.trim()).filter((sentence) => sentence.length >= 8);
}

function cut(text, max = 280) {
  if (text.length <= max) return text;
  const clipped = text.slice(0, max - 1);
  const lastSpace = clipped.lastIndexOf(" ");
  return (lastSpace > max * .65 ? clipped.slice(0, lastSpace) : clipped).trimEnd() + "…";
}

function overlapScore(sentence, queryTerms) {
  const words = new Set(terms(sentence));
  let total = 0;
  for (const term of queryTerms) if (words.has(term)) total += 1;
  return total;
}

/** Show the most relevant portion of a chunk, not its first 280 characters. */
export function relevantSnippet(question, passage, max = 280) {
  const sentences = extractSentences(passage);
  if (!sentences.length) return cut(String(passage || ""), max);
  const query = new Set(salientTerms(question));
  const isFinding = /\b(findings?|results?|conclusions?|takeaways?)\b/i.test(question);
  const scored = sentences.map((sentence, index) => ({
    sentence, index,
    score: overlapScore(sentence, query) * 3 +
      (isFinding && /\b(results?|findings?|conclusions?|shows?|demonstrates?)\b/i.test(sentence) ? 1 : 0),
  })).sort((a, b) => b.score - a.score || a.index - b.index);
  return cut(scored[0].sentence, max);
}

const NOT_FOUND = "I found your uploaded PDF, but I couldn't find an answer to that question in its text. Try a summary or use a specific term from the document.";

/** Answers are excerpts with page IDs; never synthesize unsupported facts. */
export function extractiveAnswer(question, sources) {
  const query = new Set(salientTerms(question));
  const overview = isOverviewQuestion(question);
  const findingRequest = /\b(findings?|results?|conclusions?|takeaways?)\b/i.test(question);
  const candidates = sources.flatMap((source) =>
    extractSentences(source.text).map((sentence, index) => ({
      sentence,
      filename: source.filename,
      page: source.page,
      index,
      score: overlapScore(sentence, query),
      findingBonus: findingRequest && /\b(results?|findings?|conclusions?|shows?|demonstrates?)\b/i.test(sentence) ? 1 : 0,
    }))
  );
  if (overview) {
    // Return exact extracted excerpts. Do not call them an LLM-written summary.
    candidates.sort((a, b) => b.findingBonus - a.findingBonus || a.index - b.index);
    const seen = new Set();
    const selected = candidates.filter((item) => {
      const key = item.sentence.toLowerCase();
      if (seen.has(key) || item.sentence.length < 18) return false;
      seen.add(key);
      return true;
    }).slice(0, 3);
    if (!selected.length) return "I found your PDF, but could not extract enough readable text for an overview.";
    return "Selected excerpts from your PDF:\n" + selected.map((item) =>
      "• " + cut(item.sentence, 250) + " (" + item.filename + ", p. " + item.page + ")"
    ).join("\n");
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates.find((item) => item.score >= 1);
  if (!best) return NOT_FOUND;
  return best.sentence + " (Source: " + best.filename + ", p. " + best.page + ")";
}
