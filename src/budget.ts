// Bounds the number of outside requests made during a single cron run or request.

export class BudgetExceededError extends Error {
  constructor() {
    super('Outside request budget exhausted');
    this.name = 'BudgetExceededError';
  }
}

export type Budget = {
  /** Consumes one request from the budget. Returns false when exhausted. */
  tryConsume(): boolean;
  /** Number of requests still available. */
  remaining(): number;
  /** Number of requests consumed through this budget. */
  used(): number;
};

class SharedBudget implements Budget {
  private consumed = 0;
  constructor(private readonly limit: number) {}
  tryConsume(): boolean {
    if (this.consumed >= this.limit) return false;
    this.consumed++;
    return true;
  }
  remaining(): number {
    return Math.max(0, this.limit - this.consumed);
  }
  used(): number {
    return this.consumed;
  }
}

class CappedBudget implements Budget {
  private consumed = 0;
  constructor(
    private readonly parent: Budget,
    private readonly cap: number,
  ) {}
  tryConsume(): boolean {
    if (this.consumed >= this.cap) return false;
    if (!this.parent.tryConsume()) return false;
    this.consumed++;
    return true;
  }
  remaining(): number {
    return Math.min(Math.max(0, this.cap - this.consumed), this.parent.remaining());
  }
  used(): number {
    return this.consumed;
  }
}

export function createBudget(limit: number): Budget {
  return new SharedBudget(Math.max(0, Math.floor(limit)));
}

export function createCappedBudget(parent: Budget, cap: number): Budget {
  return new CappedBudget(parent, Math.max(0, Math.floor(cap)));
}

/** Wraps fetch so every outside request must be charged to the budget first. */
export async function budgetedFetch(
  budget: Budget,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  if (!budget.tryConsume()) throw new BudgetExceededError();
  return fetch(input, init);
}
