/**
 * Props for inputs holding case-sensitive technical values: URLs, model ids, tokens. Mobile
 * keyboards capitalise the first character by default, which silently corrupts them
 * ("Openai/gpt-4o-mini"). Spellcheck is off too: these are identifiers, not prose.
 */
export const technicalInputProps = {
  autoCapitalize: 'none',
  autoCorrect: 'off',
  spellCheck: false,
} as const
