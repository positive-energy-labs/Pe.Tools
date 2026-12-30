namespace Pe.Revit.FamilyFoundry.Aps;

public interface IParametersTokenProvider {
    string GetAccountId();
    string GetGroupId();
    string GetCollectionId();
}
