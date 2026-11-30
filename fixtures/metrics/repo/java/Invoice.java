package billing;

public class Invoice {
    private final int[] lines;

    public Invoice(int... lines) {
        this.lines = lines;
    }

    public int due(int days, boolean strict) {
        int total = 0;
        for (int i = 0; i < lines.length; i++) {
            total += lines[i] > 0 ? lines[i] : 0;
        }
        String band = switch (days) {
            case 30 -> "net";
            default -> "late";
        };
        while (strict && total > 100) {
            total -= 10;
        }
        return total;
    }
}

interface Priced {
    int price(int quantity);
}
