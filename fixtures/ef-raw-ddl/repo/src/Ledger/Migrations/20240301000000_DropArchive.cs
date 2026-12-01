using Microsoft.EntityFrameworkCore.Migrations;

namespace Ledger.Migrations
{
    [Migration("20240301000000_DropArchive")]
    public partial class DropArchive : Migration
    {
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("DROP TABLE Archive");
        }
    }
}
