export const audienceLabels = {
    general: 'General audience',
    colleagues: 'Colleagues',
    customers: 'Customers',
    experts: 'Expert readers'
};

export const formalityLabels = { neutral: 'Neutral', casual: 'Casual', formal: 'Formal' };
export const defaultWritingGoals = { audience: 'general', formality: 'neutral' };

export function sanitizeWritingGoals(value) {
    return {
        audience: Object.hasOwn(audienceLabels, value?.audience) ? value.audience : 'general',
        formality: Object.hasOwn(formalityLabels, value?.formality) ? value.formality : 'neutral'
    };
}

const audienceInstructions = {
    general: 'Write for a general audience using clear, accessible language.',
    colleagues: 'Write for colleagues using clear, collaborative workplace language.',
    customers: 'Write for customers; be courteous and explain necessary details without inventing promises.',
    experts: 'Write for expert readers; retain precise technical terms.'
};
const formalityInstructions = {
    neutral: 'Use natural, balanced formality.',
    casual: 'Use conversational language and natural contractions; avoid a stiff register.',
    formal: 'Use polished, formal language and avoid slang.'
};

export function writingGoalsInstruction(value) {
    if (value === undefined) return '';
    const goals = sanitizeWritingGoals(value);
    return `Writing goals: ${audienceInstructions[goals.audience]} ${formalityInstructions[goals.formality]}
The formality goal controls register when another style instruction differs. Preserve facts and meaning.`;
}
