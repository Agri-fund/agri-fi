import { Test, TestingModule } from '@nestjs/testing';
import { FeeCalculatorService } from './fee-calculator.service';

describe('FeeCalculatorService', () => {
  let service: FeeCalculatorService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [FeeCalculatorService],
    }).compile();

    service = module.get<FeeCalculatorService>(FeeCalculatorService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('fee tiers', () => {
    it('applies the lowest tier fee rate for small investments', () => {
      const result = service.calculate(100);

      expect(result.grossAmount).toBe(100);
      expect(result.feeRate).toBe(0.01);
      expect(result.platformFee).toBe(1);
      expect(result.netAmount).toBe(99);
    });

    it('applies the mid tier fee rate at the tier boundary', () => {
      const result = service.calculate(1000);

      expect(result.grossAmount).toBe(1000);
      expect(result.feeRate).toBe(0.015);
      expect(result.platformFee).toBe(15);
      expect(result.netAmount).toBe(985);
    });

    it('applies the highest tier fee rate for large investments', () => {
      const result = service.calculate(10000);

      expect(result.grossAmount).toBe(10000);
      expect(result.feeRate).toBe(0.02);
      expect(result.platformFee).toBe(200);
      expect(result.netAmount).toBe(9800);
    });

    it('uses the lower tier rate just below a tier boundary', () => {
      const result = service.calculate(999.99);

      expect(result.feeRate).toBe(0.01);
      expect(result.platformFee).toBe(10);
      expect(result.netAmount).toBe(989.99);
    });

    it('uses the higher tier rate just above a tier boundary', () => {
      const result = service.calculate(1000.01);

      expect(result.feeRate).toBe(0.015);
      expect(result.platformFee).toBe(15);
      expect(result.netAmount).toBe(985.01);
    });
  });

  describe('rounding and reconciliation', () => {
    it('reconciles gross, fee, and net exactly for fractional amounts', () => {
      const result = service.calculate(123.45);

      expect(result.grossAmount).toBe(123.45);
      expect(result.platformFee).toBe(1.23);
      expect(result.netAmount).toBe(122.22);
      expect(result.platformFee + result.netAmount).toBe(result.grossAmount);
    });

    it('reconciles without rounding drift across many amounts', () => {
      const amounts = [
        0.01, 0.1, 0.99, 1.01, 9.99, 10.01, 99.99, 100.01, 333.33, 777.77,
        999.99, 1000.01, 1234.56, 4999.99, 5000.01, 9999.99, 10000.01, 12345.67,
      ];

      for (const amount of amounts) {
        const result = service.calculate(amount);

        expect(result.grossAmount).toBe(amount);
        expect(result.platformFee + result.netAmount).toBeCloseTo(amount, 10);
        expect(
          Math.round((result.platformFee + result.netAmount) * 100),
        ).toBe(Math.round(amount * 100));
      }
    });

    it('rounds the platform fee to two decimal places', () => {
      const result = service.calculate(333.33);

      expect(result.platformFee).toBe(3.33);
      expect(result.netAmount).toBe(330);
      expect(result.platformFee + result.netAmount).toBe(result.grossAmount);
    });

    it('never produces a negative net amount', () => {
      const result = service.calculate(0.01);

      expect(result.netAmount).toBeGreaterThanOrEqual(0);
      expect(result.platformFee + result.netAmount).toBe(result.grossAmount);
    });

    it('handles zero gross amount without drift', () => {
      const result = service.calculate(0);

      expect(result.grossAmount).toBe(0);
      expect(result.platformFee).toBe(0);
      expect(result.netAmount).toBe(0);
    });
  });

  describe('fee rules and exceptions disclosure', () => {
    it('discloses the applicable fee rule for the selected tier', () => {
      const result = service.calculate(500);

      expect(result.disclosure).toBeDefined();
      expect(result.disclosure.ruleDescription).toContain('1%');
      expect(result.disclosure.exceptions).toEqual([]);
    });

    it('discloses exceptions when an exception applies', () => {
      const result = service.calculate(500, { exceptionCode: 'PROMO_WAIVER' });

      expect(result.disclosure).toBeDefined();
      expect(result.disclosure.exceptions.length).toBeGreaterThan(0);
      expect(result.disclosure.exceptions[0].code).toBe('PROMO_WAIVER');
    });

    it('applies a fee waiver exception and reconciles totals', () => {
      const result = service.calculate(500, { exceptionCode: 'PROMO_WAIVER' });

      expect(result.platformFee).toBe(0);
      expect(result.netAmount).toBe(500);
      expect(result.platformFee + result.netAmount).toBe(result.grossAmount);
    });

    it('rejects invalid gross amounts', () => {
      expect(() => service.calculate(-10)).toThrow();
      expect(() => service.calculate(Number.NaN)).toThrow();
      expect(() => service.calculate(Number.POSITIVE_INFINITY)).toThrow();
    });
  });
});