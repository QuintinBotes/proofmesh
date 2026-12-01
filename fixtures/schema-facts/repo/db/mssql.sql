-- T-SQL habits: bracket names and GO between batches.
CREATE TABLE [dbo].[Widgets] (
    [Id] INT NOT NULL,
    [Name] NVARCHAR(50) NULL
)
GO
ALTER TABLE [dbo].[Widgets] ADD [Colour] NVARCHAR(20) NULL
GO
