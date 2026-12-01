#!/usr/bin/env bash
# Creates an owner and a staff login for pump "pump1".
#   ./scripts/create-users.sh                       (asks for passwords)
#   PUMP=pump2 ./scripts/create-users.sh            (another pump = another tenant)
set -euo pipefail
STACK="${STACK:-fuelcloud}"; REGION="${AWS_REGION:-ap-south-1}"; PUMP="${PUMP:-pump1}"
POOL="$(aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)"
make_user() {
  local user="$1" group="$2" pass
  read -r -s -p "Password for $user (min 8, with a number): " pass; echo
  aws cognito-idp admin-create-user --region "$REGION" --user-pool-id "$POOL" --username "$user" \
    --user-attributes Name=custom:pumpId,Value="$PUMP" --message-action SUPPRESS >/dev/null 2>&1 || echo "  ($user already exists, updating password)"
  aws cognito-idp admin-set-user-password --region "$REGION" --user-pool-id "$POOL" --username "$user" --password "$pass" --permanent
  aws cognito-idp admin-add-user-to-group --region "$REGION" --user-pool-id "$POOL" --username "$user" --group-name "$group"
  echo "  ✓ $user ($group, $PUMP)"
}
make_user "${OWNER:-owner}" owner
make_user "${STAFF:-staff1}" staff
