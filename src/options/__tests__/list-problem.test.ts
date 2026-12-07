// What Settings says when listing a provider's models fails.
import { describe, expect, it } from 'vitest';
import { VitacodeError } from '@src/llm/vitacode';
import { listProblem } from '../model-test';

describe('listProblem', () => {
  it('names each VitaCode problem in the UI language, never as a refused origin', () => {
    expect(listProblem(new VitacodeError('vitacode-unreachable', 'http://127.0.0.1:47100'), true)).toEqual({
      originRefused: false,
      message: "Can't reach VitaCode at this address. Start it with vitacode serve --port 47100.",
    });
    expect(listProblem(new VitacodeError('vitacode-password', 'http://x', 401), false).message).toBe(
      'VitaCode refused the password. Check it and save it again.',
    );
    expect(listProblem(new VitacodeError('vitacode-signin', 'http://x', 400), false).message).toBe(
      'VitaCode is signed out of V-LLM. Run vitacode login, then list the models again.',
    );
  });

  it('keeps the other providers as they were', () => {
    const refused = Object.assign(new Error('401 Unauthorized'), { status: 401 });
    expect(listProblem(refused, false).message).toBe(
      'The provider did not accept this key. Check it and save it again.',
    );
    const origin = Object.assign(new Error('Could not reach localhost'), { originRefused: true });
    expect(listProblem(origin, true)).toEqual({ originRefused: true, message: 'Could not reach localhost' });
  });
});
