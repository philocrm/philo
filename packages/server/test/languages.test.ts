import { describe, expect, it } from 'vitest'
import { pickLanguage } from '../src/i18n/languages.ts'

// ADR-0040: the sign-in dialog picks among Philo's languages from the browser's list.

describe('pickLanguage', () => {
  it('takes the best listed language Philo has, by quality, else English', () => {
    expect(pickLanguage(undefined)).toBe('en')
    expect(pickLanguage('es-MX,es;q=0.9,en;q=0.8')).toBe('es')
    expect(pickLanguage('fr-FR, en;q=0.5, es;q=0.7')).toBe('es')
    expect(pickLanguage('de, fr')).toBe('en')
    expect(pickLanguage('es;q=0, en')).toBe('en')
  })
})
