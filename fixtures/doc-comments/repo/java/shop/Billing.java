package shop;

/**
 * Bills a customer. Totals come from {@link Billing#total}.
 */
public class Billing {
    /**
     * Totals the invoice lines. Each line is in cents.
     */
    public int total(int[] lines) {
        return 0;
    }

    /**
     * Totals the old way.
     *
     * @deprecated use {@link Billing#total} instead
     */
    @Deprecated
    public int sum(int[] lines) {
        return total(lines);
    }
}
