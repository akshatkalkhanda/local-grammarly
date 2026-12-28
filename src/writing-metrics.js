export function writingMetrics(text = '') {
    const words = String(text).match(/[\p{L}\p{N}]+(?:['’‐-][\p{L}\p{N}]+)*/gu) ?? [];
    const paragraphs = text.trim() ? text.trim().split(/\n\s*\n/).length : 0;
    const sentences = text.trim() ? (text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? []).filter(part => part.trim()).length : 0;
    const readingSeconds = Math.ceil(words.length / 200 * 60);
    return {
        words: words.length,
        characters: text.length,
        paragraphs,
        sentences,
        readingTime: readingSeconds === 0 ? '0 sec' : readingSeconds < 60 ? `${readingSeconds} sec` : `${Math.ceil(readingSeconds / 60)} min`
    };
}
