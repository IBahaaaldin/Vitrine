import { tokenize } from '../engine/index.ts';
import { byId, h } from './dom.ts';

/** A plain textarea laid over a highlighted copy of its text, coloured by the engine's own lexer. */
export class Editor {
  private readonly input = byId<HTMLTextAreaElement>('sql');
  private readonly mirror = byId('highlight');
  private readonly error = byId('error');
  private errorAt: number | null = null;

  constructor(onRun: () => void) {
    this.input.addEventListener('input', () => {
      this.clearError();
      this.draw();
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      onRun();
    });
  }

  get value(): string {
    return this.input.value;
  }
  set value(sql: string) {
    this.input.value = sql;
    this.clearError();
    this.draw();
  }

  showError(message: string, at: number | null): void {
    this.error.textContent = message;
    this.error.hidden = false;
    this.errorAt = at;
    this.input.setAttribute('aria-invalid', 'true');
    this.draw();
  }

  clearError(): void {
    this.error.hidden = true;
    this.errorAt = null;
    this.input.removeAttribute('aria-invalid');
  }

  private draw(): void {
    const sql = this.input.value;
    const out: (Node | string)[] = [];
    let at = 0;
    try {
      for (const t of tokenize(sql, { comments: true })) {
        out.push(sql.slice(at, t.start));
        const bad = this.errorAt !== null && this.errorAt >= t.start && this.errorAt < t.end;
        out.push(h('span', { class: bad ? `${t.kind} bad` : t.kind }, sql.slice(t.start, t.end)));
        at = t.end;
      }
    } catch {
      // Unfinished text, such as an open quote: leave the rest plain until it lexes again.
    }
    this.mirror.replaceChildren(...out, `${sql.slice(at)}\n`);
  }
}
