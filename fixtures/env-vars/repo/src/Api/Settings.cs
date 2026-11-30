namespace Api;

public static class Settings
{
    public static string? DatabaseUrl() => Environment.GetEnvironmentVariable("DATABASE_URL");
}
