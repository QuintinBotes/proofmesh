using Microsoft.EntityFrameworkCore.Migrations;

namespace Ledger.Migrations
{
    [Migration("20240101000000_CreateEntries")]
    public partial class CreateEntries : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "Entries",
                columns: table => new
                {
                    Id = table.Column<int>(type: "int", nullable: false),
                    Amount = table.Column<decimal>(type: "decimal(18,2)", nullable: false)
                });

            migrationBuilder.Sql("CREATE INDEX IX_Entries_Amount ON Entries (Amount)");

            migrationBuilder.Sql(@"CREATE TABLE Archive (
    Id int NOT NULL,
    Payload text
);
CREATE VIEW EntryTotals AS SELECT Id, Amount FROM Entries;");
        }

        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(name: "Entries");
        }
    }
}
