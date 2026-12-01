using Microsoft.EntityFrameworkCore.Migrations;

namespace Ledger.Migrations
{
    [Migration("20240201000000_TuneEntries")]
    public partial class TuneEntries : Migration
    {
        private const string Fixup = "UPDATE Entries SET Amount = 0";

        protected override void Up(MigrationBuilder mb)
        {
            mb.AddColumn<string>(
                name: "Memo",
                table: "Entries",
                type: "nvarchar(40)",
                nullable: true);

            mb.Sql("ALTER TABLE Entries ADD Kind int NOT NULL;\nUPDATE Entries SET Kind = 1 WHERE Amount > 0");

            mb.Sql("""
                ALTER TABLE Entries DROP COLUMN Memo;
                """);

            mb.Sql("ALTER TABLE Entries " + "ADD Region varchar(8) NULL");

            var generated = "ALTER TABLE Entries ADD Ghost int";
            mb.Sql(generated);
            mb.Sql($"ALTER TABLE {Table} ADD Ghost2 int");
            mb.Sql(Fixup);
        }

        protected override void Down(MigrationBuilder mb)
        {
            mb.Sql("ALTER TABLE Entries DROP COLUMN Kind");
        }

        private const string Table = "Entries";
    }
}
