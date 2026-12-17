// Open microphone (JARVIS_OPEN_MIC=1): Jarvis hears everything while he is idle, so you need not say his name. What he hears is
// turned into text on this Mac and judged here, "was that said to me?", before anything goes to the cloud or is acted on.
const { followUpBlock } = require('./audioctx');

// Whisper writes the name in either script.
const NAMED = () => new RegExp(`(?<![\\p{L}\\p{N}])(?:${(process.env.JARVIS_NAME || 'Jarvis').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|जार्विस|जारविस)(?![\\p{L}\\p{N}])`, 'iu');

// Why not to listen right now, or ''. On a call or while you talk to another assistant your words are for someone else, headphones or not.
const block = (state, used = [], env = process.env) =>
  (state.call ? 'a call is using the microphone' : state.dictating ? 'another assistant is listening to you' : followUpBlock(state, used, { ...env, JARVIS_FOLLOW_UP: '1' }));

const JUDGE = `You hear everything an always-open microphone picks up in a room. Decide if the words were said TO Jarvis, the voice assistant that runs this Mac.
YES: a command, request or question you would put to a computer assistant, in English, Hindi or Hinglish: open, click, type, scroll, play, pause, remind, search, weather, sums, conversions, messages to send, what is on my screen.
NO: people talking to each other, one side of a phone call, a video, film, lecture or song, someone thinking aloud, half sentences.
When Jarvis spoke a moment ago you are told what he said: an answer to him ("yes", "no, cancel it", "and in euros?", "thanks") is then YES too, talk about something else is still NO.
If you are not sure, answer NO. Answer with one word: YES or NO.`;

// llm(messages) answers in one word. Anything but a clear yes, or no answer at all, means no: "Jarvis, ..." always gets through.
// said: what Jarvis said just before, if that was a moment ago.
async function forMe(text, { llm, said = '' }) {
  if (NAMED().test(text)) return true;
  const heard = `${said ? `Jarvis just said: ${JSON.stringify(said.slice(0, 200))}\n` : ''}Heard: ${JSON.stringify(text)}`;
  return /^\W*yes\b/i.test(String(await llm([{ role: 'system', content: JUDGE }, { role: 'user', content: heard }]).catch(() => '')));
}

module.exports = { block, forMe };
